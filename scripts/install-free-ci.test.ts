import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  boundedInstallProblems,
  compositeInstallProblems,
  installWorkflowPolicy,
} from "./ci-install-policy";
import {
  type Classification,
  conditionOperands,
  impliesCondition,
  importProblems,
  type InstallFreeInvocation,
  installFreeInvocations,
  lexShell,
} from "./install-free-ci";
import { HOSTED_SCAN_FACTOR } from "./script-test-timeout";
import { submodulePaths } from "./submodule-paths";
import { CI_INSTALL_ACTION } from "./workflow-actions";
import { flattenWorkflowSteps, workflowJobSteps } from "./workflow-steps";

// CI runs this file in "Test install-free CI commands" without the dependency
// install, which the check below enforces for this file too.

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CI_WORKFLOW = ".github/workflows/ci.yml";

test("Windows installs and every explicit CI cold install retain bounded logs", () => {
  for (const file of readdirSync(path.join(REPO_ROOT, ".github/workflows"))) {
    if (!file.endsWith(".yml") && !file.endsWith(".yaml")) {
      continue;
    }
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(path.join(REPO_ROOT, ".github/workflows", file), "utf-8"),
    );
    const policy = installWorkflowPolicy(file);
    switch (policy.type) {
      case "check": {
        expect(boundedInstallProblems(workflow, policy.scope), file).toEqual(
          [],
        );
        break;
      }
      case "pinned-release": {
        expect(policy.reason).toContain("pinned release SHA");
        break;
      }
      default: {
        policy satisfies never;
      }
    }
  }
});

test("every composite caller uses its job as the only outer deadline", () => {
  for (const file of readdirSync(path.join(REPO_ROOT, ".github/workflows"))) {
    if (!/\.ya?ml$/u.test(file)) {
      continue;
    }
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(path.join(REPO_ROOT, ".github/workflows", file), "utf-8"),
    );
    expect(compositeInstallProblems(workflow), file).toEqual([]);
  }
});

test("the caller policy rejects install deadlines and requires finite job bounds across platforms", () => {
  for (const run of [
    {
      uses: CI_INSTALL_ACTION,
      with: { flags: '["--frozen-lockfile","--ignore-scripts"]' },
    },
    {
      run: 'bun .workflow-tooling/scripts/ci-install.ts "$RUNNER_TEMP/bun-install/smoke.log" --frozen-lockfile',
    },
  ]) {
    for (const runner of ["windows-latest", "ubuntu-latest", "macos-latest"]) {
      const check = (step: unknown, timeout: unknown) =>
        compositeInstallProblems({
          jobs: {
            fixture: {
              "runs-on": runner,
              "timeout-minutes": timeout,
              steps: [step],
            },
          },
        });
      expect(check(run, 15)).toEqual([]);
      expect(check({ ...run, "timeout-minutes": 3 }, 15)).toContain(
        "fixture: install must use the job timeout as its only deadline",
      );
      for (const timeout of [undefined, 0, -1, "15", Infinity]) {
        expect(check(run, timeout)).toContain(
          "fixture: install needs a bounded job timeout",
        );
      }
    }
  }
});

test("the real Windows dry-run install has no deadline before its job regardless of cache restoration", () => {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(path.join(REPO_ROOT, CI_WORKFLOW), "utf-8"),
  );
  const steps = workflowJobSteps(workflow, "desktop-windows-dry-run");
  const install = steps.find((step) => step["uses"] === CI_INSTALL_ACTION);
  if (install === undefined) {
    expect.unreachable("Missing fixed-owner Windows install action");
  }
  expect(install["timeout-minutes"]).toBeUndefined();
  const check = (candidateSteps: unknown[]) =>
    boundedInstallProblems(
      {
        jobs: {
          fixture: {
            "runs-on": "windows-latest",
            "timeout-minutes": 10,
            steps: candidateSteps,
          },
        },
      },
      "windows",
    );
  expect(check(steps)).toEqual([]);
  expect(
    check(
      steps.filter(
        (step) =>
          typeof step["uses"] !== "string" ||
          !step["uses"].startsWith("stella/.github/actions/setup-bun-cached@"),
      ),
    ),
  ).toEqual([]);
  for (const limit of [2, 5, 10]) {
    expect(
      check(
        steps.map((step) =>
          step === install ? { ...step, "timeout-minutes": limit } : step,
        ),
      ),
    ).toContain(
      "fixture: install must use the job timeout as its only deadline",
    );
  }
});

test("the install guard rejects bypasses, install deadlines, unbounded jobs and lost logs", () => {
  const upload = {
    uses: "actions/upload-artifact@fixture",
    if: "failure()",
    with: { path: `\${{ runner.temp }}/bun-install/*.log` },
  };
  const install = {
    run: 'bun scripts/ci-install.ts "$RUNNER_TEMP/bun-install/scripts.log" --ignore-scripts',
  };
  const workflow = (steps: unknown[]) => ({
    jobs: {
      smoke: { "runs-on": "windows-latest", "timeout-minutes": 10, steps },
    },
  });
  expect(
    boundedInstallProblems(workflow([install, upload]), "windows"),
  ).toEqual([]);
  expect(
    boundedInstallProblems(
      workflow([{ run: "bun install" }, upload]),
      "windows",
    ),
  ).toContain("smoke: install bypasses scripts/ci-install.ts");
  expect(
    boundedInstallProblems(
      workflow([{ parallel: [{ run: "bun install" }] }, upload]),
      "windows",
    ),
  ).toContain("smoke: install bypasses scripts/ci-install.ts");
  expect(
    boundedInstallProblems(
      workflow([{ ...install, "timeout-minutes": 10 }, upload]),
      "windows",
    ),
  ).toContain("smoke: install must use the job timeout as its only deadline");
  expect(
    boundedInstallProblems(
      {
        jobs: {
          smoke: { "runs-on": "windows-latest", steps: [install, upload] },
        },
      },
      "windows",
    ),
  ).toContain("smoke: install needs a bounded job timeout");
  expect(boundedInstallProblems(workflow([install]), "windows")).toContain(
    "smoke: install needs a retained failure log",
  );
  const policy = installWorkflowPolicy("new-windows-smoke.yml");
  expect(policy.type).toBe("check");
  if (policy.type !== "check") {
    throw new Error("A new CI workflow must not inherit a release exclusion");
  }
  expect(
    boundedInstallProblems(workflow([{ run: "bun install" }]), policy.scope),
  ).toContain("smoke: install bypasses scripts/ci-install.ts");
});

test("the fixed local composite validates warning budgets without an install deadline", () => {
  const action = {
    uses: CI_INSTALL_ACTION,
    with: {
      flags:
        '["--frozen-lockfile","--ignore-scripts","--filter","@stll/scripts"]',
    },
  };
  const check = (steps: unknown[], runner = "windows-latest") =>
    boundedInstallProblems(
      {
        jobs: {
          smoke: { "runs-on": runner, "timeout-minutes": 12, steps },
        },
      },
      "all",
    );
  expect(check([action])).toEqual([]);
  expect(check([{ ...action, uses: CI_INSTALL_ACTION }])).toEqual([]);
  for (const runner of ["windows-latest", "ubuntu-latest"]) {
    expect(check([{ ...action, "timeout-minutes": 3 }], runner)).toContain(
      "smoke: install must use the job timeout as its only deadline",
    );
    expect(
      check(
        [
          {
            ...action,
            with: { ...action.with, "installer-budget-ms": "91000" },
          },
        ],
        runner,
      ),
    ).toEqual([]);
  }
  for (const budget of ["0", "invalid", "120001"]) {
    expect(
      check(
        [
          {
            ...action,
            with: { ...action.with, "installer-budget-ms": budget },
          },
        ],
        "ubuntu-latest",
      ),
    ).toContain("smoke: invalid installer budget");
  }
  expect(
    check([
      {
        ...action,
        uses: "stella/.github/actions/ci-install@abcdef1234567890",
      },
    ]),
  ).toContain("smoke: install bypasses scripts/ci-install.ts");
  expect(
    check([
      {
        ...action,
        with: { flags: '["--ignore-scripts"]' },
      },
    ]),
  ).toContain("smoke: ci-install action needs ordered frozen install flags");
  expect(
    check([
      {
        ...action,
        with: { ...action.with, "log-file": "/tmp/install.log" },
      },
    ]),
  ).toContain("smoke: ci-install action needs a retained failure log");
  expect(
    check([{ name: "Install dependencies", run: "bun install" }]),
  ).toContain("smoke: install bypasses scripts/ci-install.ts");
});

test("the fixed ci-install composite owns the bounded wrapper and failure artifact", () => {
  const action: unknown = Bun.YAML.parse(
    readFileSync(
      path.join(REPO_ROOT, ".github/actions/ci-install/action.yml"),
      "utf-8",
    ),
  );
  if (
    typeof action !== "object" ||
    action === null ||
    !("runs" in action) ||
    typeof action.runs !== "object" ||
    action.runs === null ||
    !("steps" in action.runs)
  ) {
    expect.unreachable("The fixed ci-install action must be composite");
  }
  const steps = flattenWorkflowSteps(action.runs.steps);
  const install = steps.find(
    (step) => step["name"] === "Run frozen install with progress watchdog",
  );
  expect(install?.["run"]).toBe(
    [
      'bun scripts/ci-install.ts "$',
      '{INSTALL_LOG:-$RUNNER_TEMP/bun-install/$GITHUB_JOB.log}"',
    ].join(""),
  );
  expect(install).toHaveProperty(
    "env.STELLA_CI_INSTALL_BUDGET_MS",
    `\${{ inputs.installer-budget-ms }}`,
  );
  const upload = steps.find(
    (step) =>
      typeof step["uses"] === "string" &&
      step["uses"].startsWith("actions/upload-artifact@"),
  );
  expect(upload?.["uses"]).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}/u);
  expect(upload?.["if"]).toBe("failure()");
  const uploadInputs = upload?.["with"];
  if (
    typeof uploadInputs !== "object" ||
    uploadInputs === null ||
    Array.isArray(uploadInputs) ||
    !("path" in uploadInputs)
  ) {
    expect.unreachable("The failure artifact step must declare upload inputs");
  }
  expect(uploadInputs.path).toBe(`\${{ runner.temp }}/bun-install/*.log`);
});

/** Install-free commands allowed to fetch a package to run it, with why. */
const FETCH_ALLOWLIST: readonly { command: string; reason: string }[] = [];

let fixtureRoots: string[] = [];

afterEach(() => {
  for (const root of fixtureRoots) {
    rmSync(root, { force: true, recursive: true });
  }
  fixtureRoots = [];
});

/** Writes a fixture repository and returns its root. */
const fixture = (files: Record<string, string>): string => {
  const root = mkdtempSync(path.join(tmpdir(), "install-free-ci-"));
  fixtureRoots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return root;
};

const commands = (source: string): string[] =>
  lexShell(source).flatMap((event) =>
    event.type === "command" ? [event.words.join(" ")] : [],
  );

type Environment = "ci" | "local";
const ENVIRONMENT: Environment = process.env["CI"] ? "ci" : "local";

/** The missing file a reason names, if its submodule is not checked out. */
const fileOfAbsentSubmodule = (
  root: string,
  reason: string,
): string | undefined => {
  const file = /^(?<file>.+) does not exist$/u.exec(reason)?.groups?.["file"];
  const submodule = submodulePaths(root).find((directory) =>
    file?.startsWith(`${directory}/`),
  );
  if (submodule === undefined) {
    return undefined;
  }
  const directory = path.join(root, submodule);
  return existsSync(directory) && readdirSync(directory).length > 0
    ? undefined
    : file;
};

/** Problems with one invocation; none when it runs from a bare checkout. */
const invocationProblems = (
  root: string,
  { classification, command, job, step }: InstallFreeInvocation,
  environment: Environment = ENVIRONMENT,
): string[] => {
  const at = `${job} › ${step}: ${command}`;
  const { type } = classification;
  switch (type) {
    case "files": {
      return importProblems({ entries: classification.entries, root }).map(
        (problem) => `${at}: ${problem}`,
      );
    }
    case "eval": {
      return importProblems({
        code: { cwd: classification.cwd, source: classification.code },
        entries: [],
        root,
      }).map((problem) => `${at}: ${problem}`);
    }
    case "install": {
      return [];
    }
    case "fetch": {
      return FETCH_ALLOWLIST.some((entry) => entry.command === command)
        ? []
        : [`${at}: fetches a package to run it`];
    }
    case "unclassified": {
      // CI checks the submodules out; a local worktree often does not.
      const unread =
        environment === "local"
          ? fileOfAbsentSubmodule(root, classification.reason)
          : undefined;
      if (unread !== undefined) {
        console.warn(
          `Not checked: ${unread}, its submodule is not checked out`,
        );
        return [];
      }
      return [`${at}: unclassified (${classification.reason})`];
    }
    default: {
      classification satisfies never;
      throw new Error(`Unhandled classification: ${String(type)}`);
    }
  }
};

describe("shell lexing", () => {
  test("keeps ANSI-C escaped quotes, backslashes and newlines in one literal word", () => {
    expect(
      lexShell(
        String.raw`printf '%s' $'src=\'fixture\'; rg literal\\path\n$(rg hidden)'suffix`,
      ),
    ).toEqual([
      {
        type: "command",
        words: [
          "printf",
          "%s",
          "src='fixture'; rg literal\\path\n$(rg hidden)suffix",
        ],
      },
    ]);
    expect(lexShell("printf $'line one\nline two'\ntrue")).toEqual([
      { type: "command", words: ["printf", "line one\nline two"] },
      { type: "command", words: ["true"] },
    ]);
  });

  test("decodes ANSI-C command names without interpreting literal command content", () => {
    for (const escaped of [String.raw`\x72g`, String.raw`\162\147`, "rg"]) {
      expect(lexShell(`$'${escaped}' file`)).toEqual([
        { type: "command", words: ["rg", "file"] },
      ]);
    }
    expect(lexShell(String.raw`printf $'rg\0; hidden' $'\q'`)).toEqual([
      { type: "command", words: ["printf", "rg", String.raw`\q`] },
    ]);
  });

  test("decodes ANSI-C byte escapes and preserves unknown escapes", () => {
    expect(
      lexShell(
        String.raw`printf $'\a\b\e\E\f\n\r\t\v\"' $'\0123\1234\777\x7\x72g\x\z'`,
      ),
    ).toEqual([
      {
        type: "command",
        words: [
          "printf",
          '\u0007\b\u001b\u001b\f\n\r\t\v"',
          "\n3S4\u00ff\u0007rg\\x\\z",
        ],
      },
    ]);
  });

  test("reports unsupported or unterminated ANSI-C literals instead of guessing", () => {
    expect(lexShell(String.raw`printf $'escaped\'`).at(-1)).toEqual({
      type: "unparsed",
      reason: "unterminated ANSI-C quote",
    });
    for (const escape of ["u", "U", "c"]) {
      expect(lexShell(`printf $'\\${escape}72'`).at(-1)).toEqual({
        type: "unparsed",
        reason: `unsupported ANSI-C escape \\${escape}`,
      });
    }
  });

  test("reads quoted, substituted and continued commands", () => {
    expect(
      commands(
        [
          "set -euo pipefail # a comment naming bun x",
          'out=$(bun scripts/a.ts "$x" 2>&1)',
          'read -r -a args <<<"$(bun scripts/b.ts --filters "$SHARD")"',
          "bun scripts/c.ts \\",
          "  --flag 'quoted value'",
          'echo "::warning::Re-run with \\`bun run fix\\`."',
          "grep -q 'bun scripts/not-run.ts' file",
          `curl \${conditional[@]+"\${conditional[@]}"} "$url"`,
          "(cd sub && bun install)",
        ].join("\n"),
      ),
    ).toEqual([
      "set -euo pipefail",
      "bun scripts/a.ts $x",
      "out=$(…)",
      "bun scripts/b.ts --filters $SHARD",
      "read -r -a args",
      "bun scripts/c.ts --flag quoted value",
      "echo ::warning::Re-run with `bun run fix`.",
      "grep -q bun scripts/not-run.ts file",
      `curl \${conditional[@]+"\${conditional[@]}"} $url`,
      "cd sub",
      "bun install",
    ]);
  });

  test("skips heredoc bodies", () => {
    expect(
      commands(
        ["cat <<'EOF' > out.txt", "bun scripts/a.ts", "EOF", "true"].join("\n"),
      ),
    ).toEqual(["cat", "true"]);
  });

  test("keeps only a standard-input heredoc as the command's stdin", () => {
    const stdins = (source: string) =>
      lexShell(source).flatMap((event) =>
        event.type === "command" ? [event.stdin?.body] : [],
      );
    expect(
      stdins(
        [
          "bun - <<'JS'",
          'import "a";',
          "JS",
          "cat <<-EOF",
          "\tindented",
          "\tEOF",
          "bun - 3<<EOF",
          "x",
          "EOF",
          "bun - <<EOF < file",
          "x",
          "EOF",
          "true",
        ].join("\n"),
      ),
    ).toEqual(['import "a";', "indented", undefined, undefined, undefined]);
  });

  test("reports an unterminated quote instead of guessing", () => {
    expect(lexShell("echo 'open").at(-1)).toEqual({
      reason: "unterminated single quote",
      type: "unparsed",
    });
  });

  test("finds every command that starts a line in the CI workflow", () => {
    // Every run line starting with `bun ` must surface as a lexed command, so
    // a lexing mistake cannot hide one from the classification below.
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(path.join(REPO_ROOT, CI_WORKFLOW), "utf-8"),
    );
    const runs: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value !== "object" || value === null) {
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === "run" && typeof child === "string") {
          runs.push(child);
        } else {
          collect(child);
        }
      }
    };
    collect(workflow);
    const missing = runs.flatMap((run) => {
      const lexed = commands(run);
      return run
        .split("\n")
        .map((line) =>
          line
            .trim()
            .split(/\s+/u)
            .slice(0, 2)
            .map((word) => word.replace(/^['"]|['"]$/gu, ""))
            .join(" "),
        )
        .filter((start) => start.startsWith("bun "))
        .filter((start) => !lexed.some((command) => command.includes(start)));
    });
    expect(runs.length).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });
});

describe("step conditions", () => {
  test("splits only top-level conjunctions", () => {
    expect(conditionOperands(undefined)).toEqual([]);
    expect(
      conditionOperands(
        `\${{ !cancelled() && needs.plan.outputs.ok == 'true' }}`,
      ),
    ).toEqual(["!cancelled()", "needs.plan.outputs.ok == 'true'"]);
    expect(conditionOperands("a == 'x' || b == 'y' && c")).toEqual([
      "a == 'x' || b == 'y' && c",
    ]);
    expect(conditionOperands("a && (b || c)")).toEqual(["a", "b || c"]);
    expect(conditionOperands("(a &&\n b)")).toEqual(["a", "b"]);
  });

  test("a step is covered only when its condition implies the install's", () => {
    const covers = (step: string | undefined, install: string | undefined) =>
      impliesCondition({
        install: conditionOperands(install),
        step: conditionOperands(step),
      });
    const checks = "needs.plan.outputs.checks == 'true'";

    expect(covers(undefined, undefined)).toBe(true);
    expect(covers(`${checks} && matrix.x`, checks)).toBe(true);
    expect(covers(undefined, checks)).toBe(false);
    expect(covers(`${checks} || always()`, checks)).toBe(false);
    // One alternative of an `||` install condition implies it.
    expect(
      covers(
        "matrix.suite == 'ui' && a == 'true'",
        "a == 'true' || b == 'true'",
      ),
    ).toBe(true);
    expect(covers("matrix.suite == 'ui'", "a == 'true' || b == 'true'")).toBe(
      false,
    );
  });
});

describe("install-free invocation classification", () => {
  const repository = (workflow: string, extra: Record<string, string> = {}) =>
    fixture({
      ".github/workflows/ci.yml": workflow,
      "package.json": JSON.stringify({
        scripts: {
          check: "bun scripts/check.ts && bun test scripts/check.test.ts",
          lint: "oxlint .",
          precheck: "bun scripts/pre.ts",
        },
        workspaces: ["packages/*"],
      }),
      "packages/tool/package.json": JSON.stringify({
        name: "@fixture/tool",
        scripts: { gen: "bun ../tool/gen.ts" },
      }),
      "packages/tool/gen.ts": 'import { z } from "zod";\n',
      "scripts/check.test.ts": 'import { test } from "bun:test";\n',
      "scripts/check.ts":
        'import { readFileSync } from "node:fs";\nimport "./helper";\n',
      "scripts/helper.ts": 'import { panic } from "better-result";\n',
      "scripts/pre.ts": "",
      ...extra,
    });

  test("checks Bun inside an assigned command substitution with environment assignments", () => {
    const root = repository(
      `jobs:
  fixture:
    steps:
      - run: 'x=$(A="$a" B="$b" bun scripts/s.ts)'
`,
      { "scripts/s.ts": 'import "fixture-package";\n' },
    );
    const invocations = installFreeInvocations({
      root,
      workflow: CI_WORKFLOW,
    });

    expect(invocations).toHaveLength(1);
    expect(invocations.at(0)?.classification).toEqual({
      type: "files",
      cwd: "",
      entries: ["scripts/s.ts"],
    });
    expect(
      invocations.flatMap((invocation) => invocationProblems(root, invocation)),
    ).toEqual([
      "fixture › step 1: bun scripts/s.ts: scripts/s.ts imports fixture-package",
    ]);
  });

  test.each([
    "actions/checkout",
    "stella/.github/actions/partial-clone-checkout",
  ])(
    "resolves pinned same-repository %s paths and enforces sparse import availability",
    (action) => {
      const source = (options: string, condition = "") => `jobs:
  tooling:
    steps:
      - uses: ${action}@${"a".repeat(40)}
        ${condition}
        with:
          path: .tooling
          ${options}
      - run: bun .tooling/scripts/check.ts
`;
      const complete = repository(source("sparse-checkout: scripts"));
      const invocations = installFreeInvocations({
        root: complete,
        workflow: CI_WORKFLOW,
      });
      expect(invocations.at(0)?.classification).toEqual({
        type: "files",
        cwd: "",
        entries: ["scripts/check.ts"],
      });
      expect(
        invocations.flatMap((invocation) =>
          invocationProblems(complete, invocation),
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining("imports better-result"),
        ]),
      );
      for (const options of [
        "sparse-checkout: scripts/check.ts",
        "sparse-checkout: scripts/helper.ts",
      ]) {
        const root = repository(source(options));
        const [invocation] = installFreeInvocations({
          root,
          workflow: CI_WORKFLOW,
        });
        expect(invocation?.classification).toEqual({
          type: "unclassified",
          reason: expect.stringContaining("outside sparse checkout"),
        });
      }
      // A ref may contain "@" itself, so this one can move.
      const movable = repository(
        source("sparse-checkout: scripts").replace(
          `${action}@`,
          () => `${action}@v7@`,
        ),
      );
      expect(
        installFreeInvocations({ root: movable, workflow: CI_WORKFLOW }).at(0)
          ?.classification,
      ).toEqual({
        type: "unclassified",
        reason: ".tooling/scripts/check.ts does not exist",
      });
      for (const options of [
        "repository: other/repository",
        `repository: \${{ inputs.repository }}`,
      ]) {
        const root = repository(source(options));
        expect(
          installFreeInvocations({ root, workflow: CI_WORKFLOW }).at(0)
            ?.classification,
        ).toEqual({
          type: "unclassified",
          reason: ".tooling/scripts/check.ts does not exist",
        });
      }
      const conditional = repository(
        source("sparse-checkout: scripts", "if: inputs.tooling == true"),
      );
      expect(
        installFreeInvocations({ root: conditional, workflow: CI_WORKFLOW }).at(
          0,
        )?.classification,
      ).toEqual({
        type: "unclassified",
        reason: ".tooling/scripts/check.ts does not exist",
      });
    },
  );

  test("checkout mappings cannot survive replacement or leak from parallel steps", () => {
    const checkout = {
      uses: `actions/checkout@${"a".repeat(40)}`,
      with: { path: ".tooling", "sparse-checkout": "scripts" },
    };
    for (const steps of [
      [
        checkout,
        {
          ...checkout,
          with: { path: ".tooling", repository: "other/repository" },
        },
        { run: "bun .tooling/scripts/check.ts" },
      ],
      [{ parallel: [checkout, { run: "bun .tooling/scripts/check.ts" }] }],
    ]) {
      const root = repository(JSON.stringify({ jobs: { job: { steps } } }));
      const invocations = installFreeInvocations({
        root,
        workflow: CI_WORKFLOW,
      });
      expect(invocations).toHaveLength(1);
      expect(invocations.at(0)?.classification).toEqual({
        type: "unclassified",
        reason: ".tooling/scripts/check.ts does not exist",
      });
    }
  });

  test.each([
    "actions/checkout",
    "stella/.github/actions/partial-clone-checkout",
  ])(
    "every %s form invalidates overlapping recorded source mappings",
    (action) => {
      const trustedCheckout = {
        uses: `actions/checkout@${"a".repeat(40)}`,
        with: { path: ".tooling", "sparse-checkout": "scripts" },
      };
      const replacementOptions = [
        undefined,
        {},
        { repository: "other/repository" },
        { path: ".", repository: "other/repository" },
        { path: ".tooling", repository: "other/repository" },
        { path: ".tooling/scripts", repository: "other/repository" },
        { path: `\${{ inputs.path }}`, repository: "other/repository" },
      ];
      for (const ref of ["b".repeat(40), "v7"]) {
        for (const options of replacementOptions) {
          const replacement =
            options === undefined
              ? { uses: `${action}@${ref}` }
              : { uses: `${action}@${ref}`, with: options };
          const root = repository(
            JSON.stringify({
              jobs: {
                tooling: {
                  steps: [
                    trustedCheckout,
                    { run: "bun .tooling/scripts/check.ts" },
                    replacement,
                    { run: "bun .tooling/scripts/check.ts" },
                  ],
                },
              },
            }),
          );
          const invocations = installFreeInvocations({
            root,
            workflow: CI_WORKFLOW,
          });
          expect(invocations.at(0)?.classification.type).toBe("files");
          expect(invocations.at(1)?.classification).toEqual({
            type: "unclassified",
            reason: ".tooling/scripts/check.ts does not exist",
          });
        }
      }
    },
  );

  const classify = (run: string, extra: Record<string, string> = {}) => {
    const root = repository(
      `jobs:\n  job:\n    steps:\n      - name: Step\n        run: ${JSON.stringify(run)}\n`,
      extra,
    );
    return installFreeInvocations({
      root,
      workflow: ".github/workflows/ci.yml",
    }).map(({ classification, command }) => ({ classification, command }));
  };

  const kinds = (run: string): Classification["type"][] =>
    classify(run).map(({ classification }) => classification.type);

  test("classifies scripts, tests, inline code and package scripts", () => {
    expect(
      classify(
        [
          "bun scripts/check.ts --flag",
          'bun build scripts/check.ts --target=bun --outfile "$RUNNER_TEMP/check.ts"',
          "bun test --timeout 5000 scripts/check.test.ts --preload=./scripts/pre.ts",
          "bun -p 'require(\"./package.json\").name'",
          "bun run check",
          "bun --filter @fixture/tool gen",
        ].join("\n"),
      ),
    ).toEqual([
      {
        classification: {
          cwd: "",
          entries: ["scripts/check.ts"],
          type: "files",
        },
        command: "bun scripts/check.ts --flag",
      },
      {
        classification: {
          cwd: "",
          entries: ["scripts/check.ts"],
          type: "files",
        },
        command:
          "bun build scripts/check.ts --target=bun --outfile $RUNNER_TEMP/check.ts",
      },
      {
        classification: {
          cwd: "",
          entries: ["scripts/check.test.ts", "scripts/pre.ts"],
          type: "files",
        },
        command:
          "bun test --timeout 5000 scripts/check.test.ts --preload=./scripts/pre.ts",
      },
      {
        classification: {
          code: 'require("./package.json").name',
          cwd: "",
          type: "eval",
        },
        command: 'bun -p require("./package.json").name',
      },
      {
        classification: { cwd: "", entries: ["scripts/pre.ts"], type: "files" },
        command: "bun run check › precheck: bun scripts/pre.ts",
      },
      {
        classification: {
          cwd: "",
          entries: ["scripts/check.ts"],
          type: "files",
        },
        command: "bun run check › check: bun scripts/check.ts",
      },
      {
        classification: {
          cwd: "",
          entries: ["scripts/check.test.ts"],
          type: "files",
        },
        command: "bun run check › check: bun test scripts/check.test.ts",
      },
      {
        classification: {
          cwd: "packages/tool",
          entries: ["packages/tool/gen.ts"],
          type: "files",
        },
        command: "bun --filter @fixture/tool gen › gen: bun ../tool/gen.ts",
      },
    ]);
  });

  test("fails closed on what it cannot follow", () => {
    expect(
      classify(
        [
          "bunx some-tool",
          "bun x some-tool",
          "npx some-tool",
          "bun --install=force scripts/check.ts",
          "bun test scripts",
          "bun test",
          "bun scripts/missing.ts",
          'bun "$SCRIPT"',
          "bun run lint",
          "bun run absent",
          "bun --filter @fixture/none gen",
          "bun build scripts/check.ts --minify --outfile out.ts",
          "bun build scripts/check.ts --outdir out",
          "bun build scripts/check.ts scripts/other.ts --target=bun --outfile out.ts",
          "bun build scripts/check.ts --outfile out.ts",
          "bun build scripts/check.ts --target=bun --target=bun --outfile out.ts",
          "bun build scripts/check.ts --target=bun --outfile",
          "bun build scripts/check.ts --target=bun --outfile=",
          "bun build scripts/check.ts --target=bun --outfile --minify",
          "bun --preload ./scripts/pre.ts build scripts/check.ts --target=bun --outfile out.ts",
          "bun - < scripts/check.ts",
          "bash run-in-image.sh bun scripts/check.ts",
          'cd "$TARGET" && bun scripts/check.ts',
        ].join("\n"),
      ).map(({ classification }) =>
        classification.type === "unclassified"
          ? classification.reason
          : classification.type,
      ),
    ).toEqual([
      "fetch",
      "fetch",
      "fetch",
      "unknown bun flag --install=force",
      "bun test argument scripts is not a test file",
      "bun test without a test file runs every test it finds",
      "scripts/missing.ts does not exist",
      "$SCRIPT is computed at run time",
      "runs oxlint, which the dependency install may provide",
      ".#absent is not a package.json script",
      "--filter @fixture/none names no single workspace package",
      "bun build flag --minify is not classified",
      "bun build flag --outdir is not classified",
      "bun build bundles one entry file into one --outfile with --target=bun",
      "bun build bundles one entry file into one --outfile with --target=bun",
      "bun build bundles one entry file into one --outfile with --target=bun",
      "bun build bundles one entry file into one --outfile with --target=bun",
      "bun build bundles one entry file into one --outfile with --target=bun",
      "bun build bundles one entry file into one --outfile with --target=bun",
      "bun build takes no --preload",
      "reads code from a non-heredoc stdin",
      "bash runs Bun with arguments this check cannot follow",
      "scripts/check.ts is computed at run time",
    ]);
  });

  test.each([
    "env bunx some-tool",
    "CI=true env -- bunx some-tool",
    "exec env CI=true bun x some-tool",
    "env CI=true npx some-tool",
  ])("classifies package execution through wrappers: %s", (command) => {
    expect(kinds(command)).toEqual(["fetch"]);
  });

  test.each([
    "if false; then bun ci; fi",
    "if false; then out=$(bun ci); fi",
    "if false; then (bun ci); fi",
    "(false && bun ci)",
    ...["&& true", "|| true", "&", "| cat"].flatMap((operator) => [
      `(bun ci) ${operator}`,
      `{ bun ci; } ${operator}`,
      `({ bun ci; }) ${operator}`,
    ]),
    "false && bun ci",
    "bun ci || true",
    "for item in; do bun ci; done",
    "bun ci &",
    "bun ci | cat",
    "! bun ci",
  ])("shell control flow cannot establish install coverage: %s", (install) => {
    expect(kinds(`${install}\nbun scripts/check.ts`)).toEqual([
      "install",
      "files",
    ]);
  });

  test.each(["test -d node_modules || bun install", "bun install || true"])(
    "nested script control flow cannot establish install coverage: %s",
    (setup) => {
      const root = repository(
        [
          "jobs:",
          "  job:",
          "    steps:",
          "      - run: bun run setup; bun scripts/check.ts",
          "      - run: bun scripts/check.ts",
        ].join("\n"),
        {
          "package.json": JSON.stringify({
            scripts: { setup: "bun run inner", inner: setup },
          }),
        },
      );
      expect(
        installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
          ({ classification }) => classification.type,
        ),
      ).toEqual(["install", "files", "files"]);
    },
  );

  test("straight-line nested installs retain coverage", () => {
    expect(
      classify("bun run setup; bun scripts/missing.ts", {
        "package.json": JSON.stringify({
          scripts: { setup: "bun run inner", inner: "bun ci" },
        }),
      }).map(({ classification }) => classification.type),
    ).toEqual(["install"]);
    expect(kinds("{ bun ci; }\nbun scripts/missing.ts")).toEqual(["install"]);
  });

  test.each([
    'bash -c "bun scripts/check.ts"',
    "sh -c 'bunx some-tool'",
    "bash -lc 'env npx some-tool'",
    `sh -c 'bash -c "bun scripts/check.ts"'`,
    `bash -c 'bun "'`,
    'sh -c "$SCRIPT"',
  ])("reports Bun or unparseable shell command strings: %s", (command) => {
    expect(kinds(command)).toEqual(["unclassified"]);
  });

  test.each([
    'echo "bun scripts/check.ts"',
    `bash -c 'echo "bun scripts/check.ts"'`,
    "sh -c 'echo bunx some-tool'",
  ])("ignores Bun names in shell output: %s", (command) => {
    expect(kinds(command)).toEqual([]);
  });

  test("unconditional installs retain coverage across later control flow", () => {
    expect(kinds("bun ci\nif true; then bun scripts/missing.ts; fi")).toEqual([
      "install",
    ]);
    expect(
      kinds("(if false; then bun ci; fi)\n(bun ci; bun scripts/missing.ts)"),
    ).toEqual(["install", "install"]);
  });

  test("a conditional shell install cannot cover a later workflow step", () => {
    const root = repository(
      [
        "jobs:",
        "  job:",
        "    steps:",
        "      - run: if false; then bun ci; fi",
        "      - run: bun scripts/check.ts",
      ].join("\n"),
    );
    expect(
      installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
        ({ classification }) => classification.type,
      ),
    ).toEqual(["install", "files"]);
  });

  test("commands after an install in the same directory are covered", () => {
    expect(
      kinds(
        [
          "bun scripts/check.ts",
          "bash scripts/retry.sh bun ci --ignore-scripts",
          "bun scripts/missing.ts",
        ].join("\n"),
      ),
    ).toEqual(["files", "install"]);
    expect(
      kinds(
        [
          "bun install -g turbo",
          "(cd scratch; bun install)",
          "bun scripts/check.ts",
          "(cd scratch && bun scripts/missing.ts)",
        ].join("\n"),
      ),
    ).toEqual(["install", "install", "files"]);
  });

  test("parallel siblings share only the installs available before the group", () => {
    const root = repository(
      [
        "jobs:",
        "  job:",
        "    steps:",
        "      - parallel:",
        "          - run: bun ci",
        "          - parallel:",
        "              - name: Nested invocation",
        "                run: bun scripts/check.ts",
        "      - name: After group",
        "        run: bun scripts/check.ts",
      ].join("\n"),
    );
    const invocations = installFreeInvocations({
      root,
      workflow: CI_WORKFLOW,
    });
    const files = invocations.filter(
      ({ classification }) => classification.type === "files",
    );
    expect(files).toHaveLength(1);
    expect(files.at(0)?.step).toBe("Nested invocation");
  });

  test("a parallel group waits for background installs without sharing them with siblings", () => {
    const root = repository(
      [
        "jobs:",
        "  job:",
        "    steps:",
        "      - parallel:",
        "          - id: installed",
        "            background: true",
        "            run: bun ci",
        "          - name: Concurrent invocation",
        "            run: bun scripts/check.ts",
        "      - name: After group",
        "        run: bun scripts/check.ts",
      ].join("\n"),
    );
    const files = installFreeInvocations({
      root,
      workflow: CI_WORKFLOW,
    }).filter(({ classification }) => classification.type === "files");
    expect(files).toHaveLength(1);
    expect(files.at(0)?.step).toBe("Concurrent invocation");
  });

  test("a background install covers commands only after its wait", () => {
    const root = repository(
      [
        "jobs:",
        "  job:",
        "    steps:",
        "      - id: installed",
        "        background: true",
        "        run: bun ci",
        "      - name: Before wait",
        "        run: bun scripts/check.ts",
        "      - wait: installed",
        "      - name: After wait",
        "        run: bun scripts/check.ts",
      ].join("\n"),
    );
    const files = installFreeInvocations({
      root,
      workflow: CI_WORKFLOW,
    }).filter(({ classification }) => classification.type === "files");
    expect(files).toHaveLength(1);
    expect(files.at(0)?.step).toBe("Before wait");
  });

  test("cancelled background installs stay unavailable after a wait barrier", () => {
    for (const barrier of ["- wait: cancelled", "- wait-all: null"]) {
      const root = repository(
        [
          "jobs:",
          "  job:",
          "    steps:",
          "      - id: cancelled",
          "        background: true",
          "        run: bun ci",
          "      - cancel: cancelled",
          `      ${barrier}`,
          "      - name: After cancel",
          "        run: bun scripts/check.ts",
          "      - id: retained",
          "        background: true",
          "        run: bun ci",
          "      - wait: retained",
          "      - name: After retained wait",
          "        run: bun scripts/check.ts",
        ].join("\n"),
      );
      const files = installFreeInvocations({
        root,
        workflow: CI_WORKFLOW,
      }).filter(({ classification }) => classification.type === "files");
      expect(files, barrier).toHaveLength(1);
      expect(files.at(0)?.step, barrier).toBe("After cancel");
    }
  });

  test("parallel cancellation dominates sibling waits and nested group proofs without losing other scopes", () => {
    for (const installLocation of ["before-group", "nested-sibling"] as const) {
      for (const depth of [0, 1, 2]) {
        for (const siblingWaitPosition of [
          "absent",
          "before",
          "after",
        ] as const) {
          for (const barrier of ["wait: tools", "wait-all: null"]) {
            const cancelBranch = [
              ...Array.from(
                { length: depth },
                (_, index) => `${"  ".repeat(index)}- parallel:`,
              ),
              `${"  ".repeat(depth)}- cancel: tools`,
            ].join("\n");
            const siblingWait = "- wait: tools";
            const installerBranch = [
              "- parallel:",
              "  - id: tools",
              "    background: true",
              "    run: bun ci",
            ].join("\n");
            const parallelBranches = [cancelBranch];
            if (siblingWaitPosition === "before") {
              parallelBranches.unshift(siblingWait);
            }
            if (siblingWaitPosition === "after") {
              parallelBranches.push(siblingWait);
            }
            if (installLocation === "nested-sibling") {
              parallelBranches.unshift(installerBranch);
            }
            const parallelSteps = parallelBranches
              .flatMap((branch) =>
                branch.split("\n").map((line) => `          ${line}`),
              )
              .join("\n");
            const root = repository(
              [
                "jobs:",
                "  job:",
                "    steps:",
                "      - id: retained",
                "        background: true",
                "        run: bun ci",
                "        working-directory: packages/tool",
                "      - wait: retained",
                ...(installLocation === "before-group"
                  ? [
                      "      - id: tools",
                      "        background: true",
                      "        run: bun ci",
                    ]
                  : []),
                "      - parallel:",
                parallelSteps,
                `      - ${barrier}`,
                "      - name: After cancel",
                "        run: bun scripts/check.ts",
                "      - name: Retained install scope",
                "        run: bun gen.ts",
                "        working-directory: packages/tool",
              ].join("\n"),
            );
            const files = installFreeInvocations({
              root,
              workflow: CI_WORKFLOW,
            }).filter(({ classification }) => classification.type === "files");
            const scenario = {
              installLocation,
              depth,
              siblingWaitPosition,
              barrier,
            };
            expect(files, JSON.stringify(scenario)).toHaveLength(1);
            expect(files.at(0)?.step, JSON.stringify(scenario)).toBe(
              "After cancel",
            );
          }
        }
      }
    }
  });

  const continuationCases: readonly {
    continuation: string;
    kinds: Classification["type"][];
  }[] = [
    { continuation: "true", kinds: ["install", "files"] },
    { continuation: `\${{ inputs.optional }}`, kinds: ["install", "files"] },
    { continuation: "false", kinds: ["install"] },
  ];
  test.each(continuationCases)(
    "an install with continue-on-error $continuation covers only successful steps",
    ({ continuation, kinds: expectedKinds }) => {
      for (const directive of [
        "run: bun ci",
        "uses: ./.github/actions/install",
      ]) {
        const root = repository(
          [
            "jobs:",
            "  job:",
            "    steps:",
            `      - ${directive}`,
            `        continue-on-error: ${continuation}`,
            "      - run: bun scripts/check.ts",
          ].join("\n"),
          {
            ".github/actions/install/action.yml":
              "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: bun ci\n",
          },
        );
        expect(
          installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
            ({ classification }) => classification.type,
          ),
          directive,
        ).toEqual(expectedKinds);
      }
    },
  );

  test("a later step is covered only by an install its condition implies", () => {
    const root = repository(
      [
        "jobs:",
        "  job:",
        "    steps:",
        "      - name: Before",
        "        run: bun scripts/check.ts",
        "      - name: Install",
        "        if: needs.plan.outputs.checks == 'true'",
        "        run: bun ci",
        "      - name: Gated",
        "        if: needs.plan.outputs.checks == 'true' && matrix.x == 'a'",
        "        run: bun scripts/missing.ts",
        "      - name: Ungated",
        "        run: bun scripts/check.ts",
        "      - name: Other gate",
        "        if: needs.plan.outputs.other == 'true'",
        "        run: bun scripts/check.ts",
        "  composite:",
        "    steps:",
        "      - uses: ./.github/actions/setup",
        "      - name: After action",
        "        run: bun scripts/missing.ts",
        "  conditional-composite:",
        "    steps:",
        "      - uses: ./.github/actions/maybe-setup",
        "      - name: After conditional action",
        "        run: bun scripts/check.ts",
        "  called:",
        "    uses: ./.github/workflows/called.yml",
      ].join("\n"),
      {
        ".github/actions/maybe-setup/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          "    - if: inputs.install == 'true'",
          "      shell: bash",
          "      run: bun ci",
        ].join("\n"),
        ".github/actions/setup/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          "    - name: Inner check",
          "      shell: bash",
          "      run: bun scripts/check.ts",
          "    - name: Install",
          "      shell: bash",
          "      run: bun ci",
        ].join("\n"),
        ".github/workflows/called.yml": [
          "on: workflow_call",
          "jobs:",
          "  inner:",
          "    steps:",
          "      - name: Called step",
          "        run: bun scripts/check.ts",
        ].join("\n"),
      },
    );

    expect(
      installFreeInvocations({
        root,
        workflow: ".github/workflows/ci.yml",
      }).map(
        ({ classification, job, step }) =>
          `${job} | ${step} | ${classification.type}`,
      ),
    ).toEqual([
      "job | Before | files",
      "job | Install | install",
      "job | Ungated | files",
      "job | Other gate | files",
      "composite | ./.github/actions/setup › Inner check | files",
      "composite | ./.github/actions/setup › Install | install",
      "conditional-composite | ./.github/actions/maybe-setup › step 1 | install",
      "conditional-composite | After conditional action | files",
      "called › inner | Called step | files",
    ]);
  });

  test.each([
    { guard: "steps.install.outcome == 'success'", covered: true },
    {
      guard: "!cancelled() && (steps.install.outcome == 'success')",
      covered: true,
    },
    { guard: "steps.install.outcome == 'failure'", covered: false },
    { guard: "steps.install.outcome == 'skipped'", covered: false },
    { guard: "steps.install.conclusion == 'success'", covered: false },
    { guard: "steps.other.outcome == 'success'", covered: false },
    { guard: "steps.install.outcome == 'success' || always()", covered: false },
    {
      guard:
        "(steps.install.outcome == 'success' && matrix.a) || (steps.install.outcome == 'success' && matrix.b)",
      covered: true,
    },
  ])(
    "successful install outcomes establish coverage: $guard",
    ({ guard, covered }) => {
      for (const continuation of ["false", "true", `\${{ inputs.optional }}`]) {
        for (const directive of [
          "run: bun ci",
          "uses: ./.github/actions/install",
        ]) {
          const root = repository(
            [
              "jobs:",
              "  job:",
              "    steps:",
              `      - ${directive}`,
              "        id: install",
              `        if: \${{ !cancelled() && steps.checkout.outcome == 'success' && inputs.checks }}`,
              `        continue-on-error: ${continuation}`,
              "      - run: bun scripts/check.ts",
              `        if: \${{ ${guard} }}`,
            ].join("\n"),
            {
              ".github/actions/install/action.yml":
                "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: bun ci\n",
            },
          );
          expect(
            installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
              ({ classification }) => classification.type,
            ),
            `${directive}; continue-on-error: ${continuation}`,
          ).toEqual(covered ? ["install"] : ["install", "files"]);
        }
      }
    },
  );

  test.each([
    {
      guard: "steps.one.outcome == 'success' || steps.two.outcome == 'success'",
      covered: true,
    },
    {
      guard:
        "!cancelled() && (steps.two.outcome == 'success' || (matrix.a && steps.one.outcome == 'success'))",
      covered: true,
    },
    {
      guard:
        "(matrix.a || matrix.b) && (steps.one.outcome == 'success' || steps.two.outcome == 'success')",
      covered: true,
    },
    {
      guard:
        "steps.one.outcome == 'success' || (matrix.a && (steps.two.outcome == 'success' || steps.one.outcome == 'success'))",
      covered: true,
    },
    // One case without a successful install in the folder is enough to fail.
    {
      guard:
        "steps.one.outcome == 'success' || steps.two.outcome == 'success' || matrix.a",
      covered: false,
    },
    {
      guard:
        "steps.one.outcome == 'success' || (matrix.a && (steps.two.outcome == 'success' || matrix.b))",
      covered: false,
    },
    {
      guard: "steps.one.outcome == 'success' || steps.two.outcome == 'failure'",
      covered: false,
    },
    {
      guard:
        "steps.one.outcome == 'success' || steps.elsewhere.outcome == 'success'",
      covered: false,
    },
    { guard: "!cancelled()", covered: false },
  ])(
    "alternative installs establish coverage only together: $guard",
    ({ guard, covered }) => {
      const root = repository(
        [
          "jobs:",
          "  job:",
          "    steps:",
          "      - run: bun ci",
          "        id: one",
          "        if: inputs.full != 'true'",
          "      - run: bun ci",
          "        id: two",
          "        if: inputs.full == 'true'",
          "      - run: bun ci",
          "        id: elsewhere",
          "        working-directory: apps",
          "      - run: bun scripts/check.ts",
          `        if: \${{ ${guard} }}`,
        ].join("\n"),
      );
      expect(
        installFreeInvocations({ root, workflow: CI_WORKFLOW })
          .map(({ classification }) => classification.type)
          .filter((type) => type !== "install"),
      ).toEqual(covered ? [] : ["files"]);
    },
  );

  test.each([
    "if false; then bun ci; fi",
    "bun ci || true",
    "bun install -g turbo",
  ])(
    "a successful step cannot prove a conditional or global install: %s",
    (run) => {
      const root = repository(
        [
          "jobs:",
          "  job:",
          "    steps:",
          `      - run: ${run}`,
          "        id: install",
          "        continue-on-error: true",
          "      - run: bun scripts/check.ts",
          "        if: steps.install.outcome == 'success'",
        ].join("\n"),
      );
      expect(
        installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
          ({ classification }) => classification.type,
        ),
      ).toEqual(["install", "files"]);
    },
  );

  test("successful outcome coverage stays in the installed directory and composite scope", () => {
    const root = repository(
      [
        "jobs:",
        "  job:",
        "    steps:",
        "      - uses: ./.github/actions/install",
        "        id: setup",
        "      - run: bun packages/tool/gen.ts",
        "        working-directory: packages/tool",
        "        if: steps.setup.outcome == 'success'",
        "      - run: bun scripts/check.ts",
        "        if: steps.setup.outcome == 'success'",
        "      - run: bun packages/tool/gen.ts",
        "        if: steps.install.outcome == 'success'",
      ].join("\n"),
      {
        ".github/actions/install/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          "    - run: bun ci",
          "      shell: bash",
          "      id: install",
          "      working-directory: packages/tool",
          "    - run: bun gen.ts",
          "      shell: bash",
          "      working-directory: packages/tool",
          "      if: steps.install.outcome == 'success'",
        ].join("\n"),
      },
    );
    expect(
      installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
        ({ classification }) => classification.type,
      ),
    ).toEqual(["install", "files", "files"]);
  });

  test("checks code a heredoc feeds to `bun -` like inline code", () => {
    expect(
      classify(
        ["bun --no-env-file - <<'JS'", 'import { z } from "zod";', "JS"].join(
          "\n",
        ),
      ),
    ).toEqual([
      {
        classification: {
          code: 'import { z } from "zod";',
          cwd: "",
          type: "eval",
        },
        command: "bun --no-env-file -",
      },
    ]);
    expect(
      kinds(["bun -r ./scripts/pre.ts - <<'JS'", "1", "JS"].join("\n")),
    ).toEqual(["unclassified"]);
  });

  test("reports every installed package a file or inline code imports", () => {
    const root = repository("jobs: {}\n");

    expect(importProblems({ entries: ["scripts/check.ts"], root })).toEqual([
      "scripts/helper.ts imports better-result",
    ]);
    expect(
      importProblems({
        code: { cwd: "", source: 'require("./package.json"); require("zod");' },
        entries: [],
        root,
      }),
    ).toEqual(["inline code in . imports zod"]);
    expect(
      importProblems({ entries: ["scripts/check.test.ts"], root }),
    ).toEqual([]);
  });
  test("Bun can format a bare checkout without installing a package", () => {
    const source =
      'Bun.spawnSync([process.execPath, "fmt", "--check", "sample.json"]);';
    const root = fixture({
      "check.ts": source,
      "sample.json": "{}\n",
      "bunfig.toml": '[install]\nauto = "disable"\n',
    });
    const check = Bun.spawnSync(
      [process.execPath, "fmt", "--check", "sample.json"],
      { cwd: root },
    );
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    expect(importProblems({ root, entries: ["check.ts"] })).toEqual([]);
  });

  test("explicit bun run treats built-ins, test and install commands as package scripts", () => {
    const root = fixture({ "check.ts": "" });
    const check = (launcher: string, args: string[]) => {
      const flags = args.map((arg) => JSON.stringify(arg)).join(", ");
      writeFileSync(
        path.join(root, "check.ts"),
        `Bun.spawnSync([${launcher}, ${flags}]);`,
      );
      return importProblems({ root, entries: ["check.ts"] });
    };
    for (const launcher of ["process.execPath", '"bun"']) {
      for (const name of ["fmt", "test", "ci", "install", "add", "i"]) {
        expect(check(launcher, [name])).toEqual([]);
        expect(check(launcher, ["run", name])).toEqual([
          `check.ts launches installed Bun CLI ${name}`,
        ]);
      }
    }
  });

  test("installed Bun CLIs in subprocesses require the dependency install", () => {
    for (const launcher of ["process.execPath", '"bun"', "`bun`"]) {
      for (const method of ["spawn", "spawnSync"]) {
        const source = `Bun.${method}([${launcher}, "--bun", "oxlint", "changed.ts"]);`;
        const root = fixture({ "check.ts": source });
        expect(importProblems({ root, entries: ["check.ts"] })).toEqual([
          "check.ts launches installed Bun CLI oxlint",
        ]);
        expect(
          importProblems({ root, entries: [], code: { cwd: "", source } }),
        ).toEqual(["inline code in . launches installed Bun CLI oxlint"]);
        writeFileSync(
          path.join(root, "check.ts"),
          `const fixture = ${JSON.stringify(source)};\n// ${source}\nBun.spawnSync([process.execPath, "scripts/check.ts"]);`,
        );
        expect(importProblems({ root, entries: ["check.ts"] })).toEqual([]);
      }
    }
  });

  test("static template CLI arguments are installed dependencies, computed templates stay unclassified", () => {
    for (const argument of ["`oxlint`", `\`ox\${name}\``, "`ox\\lint`"]) {
      const source = `Bun.spawnSync([process.execPath, ${argument}, "changed.ts"]);`;
      const root = fixture({ "check.ts": source });
      expect(importProblems({ root, entries: ["check.ts"] })).toEqual(
        argument === "`oxlint`"
          ? ["check.ts launches installed Bun CLI oxlint"]
          : [],
      );
    }
  });

  test("the type-aware autofix fixture cannot run from a bare checkout", () => {
    expect(
      importProblems({
        root: REPO_ROOT,
        entries: ["scripts/autofix-type-aware.test.ts"],
      }),
    ).toContain("packages/scripts/src/syntax-tree.ts imports oxc-parser");
  });

  test("an install through a retry helper copy outside scripts/ is an install", () => {
    for (const helper of [
      '"$RELEASE_TOOLING/scripts/retry.sh"',
      "./scripts/retry.sh",
      "tooling/retry.sh",
      '"$NETWORK_RETRY_SCRIPT"',
    ]) {
      expect(
        classify(`bash ${helper} bun ci --ignore-scripts`).map(
          ({ classification }) => classification.type,
        ),
      ).toEqual(["install"]);
    }
    // A helper whose name only ends in retry.sh is a different program.
    expect(
      classify("bash scripts/gh-retry.sh bun ci --ignore-scripts").map(
        ({ classification }) => classification.type,
      ),
    ).not.toEqual(["install"]);
  });

  test("a release gate recorder run is followed to the command it runs", () => {
    for (const helper of [
      '"$RUNNER_TEMP/release-gate.sh"',
      "scripts/release-gate.sh",
    ]) {
      expect(
        classify(`bash ${helper} run audit bun ci --ignore-scripts`).map(
          ({ classification }) => classification.type,
        ),
      ).toEqual(["install"]);
    }
    // Only `run <gate>` hands its words to a command.
    expect(
      classify("bash scripts/release-gate.sh verdict bun ci").map(
        ({ classification }) => classification.type,
      ),
    ).not.toEqual(["install"]);
  });

  test("bounded installs and planner calls retain dependency coverage", () => {
    for (const prefix of [
      ...["0", "1.5", ".5", "1.", "2s", "3.5m", "4h", "5d"].map(
        (duration) => `timeout ${duration}`,
      ),
      "timeout 120s",
      "timeout --kill-after=10s 120s",
      "timeout -k 10s 120s",
      "timeout --signal TERM -- 120s",
    ]) {
      const root = repository(
        [
          "jobs:",
          "  job:",
          "    steps:",
          `      - run: bash scripts/retry.sh ${prefix} bun ci --ignore-scripts`,
          "        id: installed",
          "        if: inputs.run == true",
          `      - run: ${prefix} bun scripts/check.ts`,
          "        if: steps.installed.outcome == 'success'",
        ].join("\n"),
      );
      expect(
        installFreeInvocations({ root, workflow: CI_WORKFLOW }).map(
          ({ classification }) => classification.type,
        ),
      ).toEqual(["install"]);
      expect(
        classify(`${prefix} bun scripts/check.ts`).map(
          ({ classification }) => classification.type,
        ),
      ).toEqual(["files"]);
    }
  });

  test("timeout invalid durations and options cannot certify dependency installation", () => {
    for (const option of [
      "--help",
      "--version",
      "--unknown",
      "invalid",
      "1ss",
      "1..5",
      "1x",
      "-1",
      "--kill-after=invalid 120s",
      "-k invalid 120s",
      "-kinvalid 120s",
    ]) {
      const root = repository(
        [
          "jobs:",
          "  job:",
          "    steps:",
          `      - run: timeout ${option} bun ci`,
          "        id: installed",
          "      - run: bun scripts/check.ts",
          "        if: steps.installed.outcome == 'success'",
        ].join("\n"),
      );
      const invocations = installFreeInvocations({
        root,
        workflow: CI_WORKFLOW,
      });
      expect(
        invocations.some(
          ({ classification }) => classification.type === "install",
        ),
      ).toBe(false);
      expect(
        invocations.some(
          ({ classification }) =>
            classification.type === "files" &&
            classification.entries.includes("scripts/check.ts"),
        ),
      ).toBe(true);
    }
  });
});

describe("a called file that does not exist", () => {
  const SUBMODULE_SCRIPT = "shared/rules/scripts/check.ts";
  const problems = ({
    file,
    environment,
    submodule = {},
  }: {
    file: string;
    environment: Environment;
    submodule?: Record<string, string>;
  }) => {
    const root = fixture({
      ".gitmodules":
        '[submodule "rules"]\n\tpath = shared/rules\n\turl = https://example.com/rules.git\n',
      [CI_WORKFLOW]: `jobs:\n  check:\n    steps:\n      - name: Check\n        run: bun ${file}\n`,
      ...submodule,
    });
    mkdirSync(path.join(root, "shared/rules"), { recursive: true });
    const invocations = installFreeInvocations({ root, workflow: CI_WORKFLOW });
    expect(invocations).toHaveLength(1);
    return invocations.flatMap((invocation) =>
      invocationProblems(root, invocation, environment),
    );
  };
  const missing = (file: string) => [
    `check › Check: bun ${file}: unclassified (${file} does not exist)`,
  ];

  test("is left out in a local submodule that is not checked out", () => {
    expect(problems({ file: SUBMODULE_SCRIPT, environment: "local" })).toEqual(
      [],
    );
  });

  test("is a problem in CI, which checks the submodule out", () => {
    expect(problems({ file: SUBMODULE_SCRIPT, environment: "ci" })).toEqual(
      missing(SUBMODULE_SCRIPT),
    );
  });

  test.each(["scripts/check.ts", "shared/rules-other/check.ts"])(
    "is a problem outside a submodule: %s",
    (file) => {
      expect(problems({ file, environment: "local" })).toEqual(missing(file));
    },
  );

  test("is a problem in a submodule that is checked out", () => {
    expect(
      problems({
        file: SUBMODULE_SCRIPT,
        environment: "local",
        submodule: { "shared/rules/README.md": "" },
      }),
    ).toEqual(missing(SUBMODULE_SCRIPT));
  });
});

test("everything CI runs without the dependency install imports only built-ins", () => {
  const invocations = installFreeInvocations({
    root: REPO_ROOT,
    workflow: CI_WORKFLOW,
  });
  const loaded = new Set(
    invocations.flatMap(({ classification }) =>
      classification.type === "files" ? classification.entries : [],
    ),
  );
  // The walk reaches the steps that are install-free on purpose, this guard
  // among them, so a broken walk cannot pass by finding nothing.
  for (const file of [
    "scripts/check-api-deployment.test.ts",
    "scripts/check-standalone-lockfiles.ts",
    "scripts/detect-e2e-changes.test.ts",
    "scripts/e2e-spec-shards-core.ts",
    "scripts/install-free-ci.test.ts",
    "scripts/ci-pr-jobs-cli.ts",
    "scripts/ui-playground-shards.ts",
  ]) {
    expect(loaded).toContain(file);
  }
  expect(
    invocations.some(({ command }) =>
      command.startsWith("bun run policies:check › "),
    ),
  ).toBe(true);
  for (const entry of FETCH_ALLOWLIST) {
    expect(invocations.map(({ command }) => command)).toContain(entry.command);
  }

  expect(
    invocations.flatMap((invocation) =>
      invocationProblems(REPO_ROOT, invocation),
    ),
  ).toEqual([]);
});

// Bun commands that cannot fetch a package: lockfile operations and runs that
// disable auto-install explicitly.
const NO_FETCH_COMMAND =
  /^bun(?:\s+--[\w-]+)*\s+(?:dedupe\b|[^\n]*--no-install\b)/u;

test("preserved staging proof commands resolve to their built-in import closure", () => {
  const invocations = installFreeInvocations({
    root: REPO_ROOT,
    workflow: ".github/workflows/deploy-staging.yml",
  }).filter(
    ({ job, step }) =>
      job === "promote-staging" &&
      step === "Verify staging serves the release commit and environment",
  );
  expect(invocations.map(({ classification }) => classification)).toEqual([
    {
      type: "files",
      cwd: "",
      entries: ["scripts/staging-proof-readiness-cli.ts"],
    },
    {
      type: "files",
      cwd: "",
      entries: ["scripts/staging-proof-readiness-cli.ts"],
    },
  ]);
  for (const invocation of invocations) {
    expect(invocationProblems(REPO_ROOT, invocation)).toEqual([]);
  }
});

// timeout: follows the install-free import graph across all workflows.
test(
  "every workflow's install-free Bun commands load only built-ins",
  () => {
    const workflows = readdirSync(path.join(REPO_ROOT, ".github/workflows"))
      .filter((name) => /\.ya?ml$/u.test(name))
      .map((name) => `.github/workflows/${name}`);
    expect(workflows).toContain(CI_WORKFLOW);
    const problems = workflows.flatMap((workflow) =>
      installFreeInvocations({ root: REPO_ROOT, workflow }).flatMap(
        (invocation) =>
          invocation.classification.type === "unclassified" &&
          NO_FETCH_COMMAND.test(invocation.command)
            ? []
            : invocationProblems(REPO_ROOT, invocation).map(
                (problem) => `${workflow}: ${problem}`,
              ),
      ),
    );
    expect(problems).toEqual([]);
  },
  2000 * HOSTED_SCAN_FACTOR,
);

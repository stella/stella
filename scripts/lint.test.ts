import { describe, expect, test } from "bun:test";
import path from "node:path";

import {
  isRuntimeCrashOutcome,
  runWithCrashRetry,
  scopedLintReport,
} from "./lint";
import {
  formatLintCommand,
  lintCommand,
  type LintInvocation,
  parseLintArguments,
} from "./lint-command";

const ROOT = path.resolve(import.meta.dir, "..");

const commandFor = (argv: readonly string[]): string => {
  const parsed = parseLintArguments(argv);
  if ("error" in parsed) {
    throw new Error(parsed.error);
  }
  return formatLintCommand(lintCommand(parsed.options, parsed.args));
};

// Each pair is a lint command as package scripts and shell scripts spelled it
// before the entry script existed, and the entry-script arguments that
// replace it. The entry script must start exactly the old command.
const EQUIVALENT_COMMANDS: readonly [string, readonly string[]][] = [
  [
    "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --type-check packages/errors",
    ["packages/errors"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --type-aware --fix packages/errors",
    ["--fix", "packages/errors"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --type-check apps/landing/astro.config.mjs apps/landing/src",
    ["apps/landing/astro.config.mjs", "apps/landing/src"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --type-check --ignore-pattern 'apps/api/src/lib/**' apps/api",
    ["--ignore-pattern", "apps/api/src/lib/**", "apps/api"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --debug timings --format=default apps/web",
    ["--no-type-check", "--debug", "timings", "--format=default", "apps/web"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error .claude/mcp/doc-sources.ts",
    ["--no-type-aware", ".claude/mcp/doc-sources.ts"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c lint/design/oxlint.config.ts packages/ui/src/button.tsx",
    ["--config=design", "packages/ui/src/button.tsx"],
  ],
  [
    "bun lint --no-script --flavor=oxlint -c lint/result-boundary/oxlint.config.ts --deny-warnings apps/api/src/lib/a.ts",
    ["--config=result-boundary", "--deny-warnings", "apps/api/src/lib/a.ts"],
  ],
];

describe("lint entry script", () => {
  test.each(EQUIVALENT_COMMANDS)("starts %s", (expected, argv) => {
    expect(commandFor(argv)).toBe(expected);
  });

  test("hands everything after the first linter argument to the linter", () => {
    // `bun run lint --fix` in a workspace appends `--fix` after the paths;
    // it reaches the linter on top of the full check, not as the fix pass.
    expect(commandFor(["packages/errors", "--fix"])).toBe(
      "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --type-check packages/errors --fix",
    );
    expect(commandFor(["--", "--fix"])).toBe(
      "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --type-check --fix",
    );
  });

  test("reads --dry-run and rejects an unknown config", () => {
    const parsed: LintInvocation | { error: string } = parseLintArguments([
      "--dry-run",
      "packages/errors",
    ]);
    expect(parsed).toEqual({
      options: {},
      args: ["packages/errors"],
      dryRun: true,
    });
    expect(parseLintArguments(["--config=nope", "a.ts"])).toEqual({
      error:
        'unknown lint config "nope"; expected one of main, design, result-boundary, tailwind',
    });
  });

  test("builds the native command for the Tailwind pass", () => {
    expect(
      lintCommand({ config: "tailwind" }, ["--format", "json", "apps/web"]),
    ).toEqual([
      "bun",
      "lint",
      "--no-script",
      "--flavor=oxlint",
      "-c",
      "lint/tailwind/oxlint.config.ts",
      "--format",
      "json",
      "apps/web",
    ]);
  });

  test("the pre-commit fix pass carries only the config and --fix", () => {
    expect(
      lintCommand({ mode: "fix", typeAware: false }, ["--threads=2", "a.ts"]),
    ).toEqual([
      "bun",
      "lint",
      "--no-script",
      "--flavor=oxlint",
      "-c",
      "oxlint.config.ts",
      "--fix",
      "--threads=2",
      "a.ts",
    ]);
  });

  test("--dry-run prints the command without running the linter", () => {
    const result = Bun.spawnSync(
      ["bun", "scripts/lint.ts", "--dry-run", "packages/errors"],
      { cwd: ROOT },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(
      "bun lint --no-script --flavor=oxlint -c oxlint.config.ts --report-unused-disable-directives-severity=error --type-aware --type-check packages/errors\n",
    );
  });

  test("refuses an unknown config before starting the linter", () => {
    const result = Bun.spawnSync(
      ["bun", "scripts/lint.ts", "--config=nope", "packages/errors"],
      { cwd: ROOT, stderr: "pipe" },
    );
    expect(result.exitCode).toBe(2);
  });

  test("retries once on a native runtime crash signal and never retries normal lint errors", async () => {
    expect(
      isRuntimeCrashOutcome({ exitCode: null, signalCode: "SIGSEGV" }),
    ).toBe(true);
    expect(isRuntimeCrashOutcome({ exitCode: 139, signalCode: null })).toBe(
      true,
    );
    expect(isRuntimeCrashOutcome({ exitCode: 1, signalCode: null })).toBe(
      false,
    );
    expect(
      isRuntimeCrashOutcome({ exitCode: null, signalCode: "SIGTERM" }),
    ).toBe(false);

    let crashAttempts = 0;
    const warnings: string[] = [];
    const recovered = await runWithCrashRetry(
      async () => {
        crashAttempts += 1;
        return crashAttempts === 1
          ? { exitCode: null, signalCode: "SIGSEGV" }
          : { exitCode: 0, signalCode: null };
      },
      (msg) => {
        warnings.push(msg);
      },
    );
    expect(recovered).toEqual({ exitCode: 0, signalCode: null });
    expect(crashAttempts).toBe(2);
    expect(warnings).toHaveLength(1);

    let lintErrorAttempts = 0;
    const failed = await runWithCrashRetry(async () => {
      lintErrorAttempts += 1;
      return { exitCode: 1, signalCode: null };
    });
    expect(failed).toEqual({ exitCode: 1, signalCode: null });
    expect(lintErrorAttempts).toBe(1);
  });
});

test("only newly introduced native diagnostics on unchanged lines can be deferred", () => {
  const filename = "scripts/example.ts";
  const finding = {
    code: "bun(no-array-just-to-count)",
    message: "count separators",
    severity: "error",
    filename,
    labels: [{ span: { line: 8, column: 2 } }],
  };
  const report = { diagnostics: [finding] };
  expect(scopedLintReport(report, () => false)).toEqual({
    messages: [],
    deferred: new Map([[finding.code, 1]]),
  });
  expect(
    scopedLintReport(report, (file, line) => file === filename && line === 8)
      ?.messages,
  ).toHaveLength(1);
  const directive = {
    message: "Unused oxlint-disable directive (no problems were reported).",
    filename,
    severity: "error",
    labels: [{ span: { line: 12, column: 3 } }],
  };
  expect(
    scopedLintReport({ diagnostics: [finding, directive] }, () => false),
  ).toEqual({
    messages: [`${filename}:12:3 error: ${directive.message}`],
    deferred: new Map([[finding.code, 1]]),
  });
  for (const other of [
    { code: "bun:test(valid-title)" },
    { code: "typescript(no-floating-promises)" },
    { code: "custom(no-array-just-to-count)" },
    { labels: [] },
    { severity: "warning" },
  ]) {
    expect(
      scopedLintReport(
        { diagnostics: [finding, { ...finding, ...other }] },
        () => false,
      )?.messages,
    ).toHaveLength(1);
  }
  for (const malformed of [
    null,
    {},
    { diagnostics: [] },
    { diagnostics: [finding, {}] },
  ]) {
    expect(scopedLintReport(malformed, () => false)).toBeUndefined();
  }
});

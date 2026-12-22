#!/usr/bin/env bun
/**
 * The one entry point every repository lint goes through.
 *
 * Workspace `lint` / `lint:fix` scripts, the root lint scripts, the
 * pre-commit fix pass, `lint:changed`, the root-script lint and the narrow
 * passes over the design, result-boundary and Tailwind configs all run the
 * command `scripts/lint-command.ts` builds. Callers name only what they lint
 * (paths) and any extra linter flags; that module owns the linter binary, the
 * config files and the flags every lint shares, so swapping the linter is an
 * edit to its `LINTER` block and nothing else.
 *
 * Run from the repository root (workspace scripts `cd ../..` first):
 *
 *   bun scripts/lint.ts [options] [linter arguments...]
 *
 * Options come first; the first argument that is not one (or `--`) ends
 * them, and it and everything after it go to the linter unchanged and in
 * order. So `bun run lint --fix` in a workspace still hands `--fix` to the
 * linter on top of the full check, exactly as before.
 *
 *   --files           prepare missing Tailwind snapshots for explicit file paths
 *   --config=<name>   main (default), design, result-boundary or tailwind
 *   --fix             the fix pass (the `lint:fix` shape)
 *   --no-type-check   keep the type-aware rules, skip the type check
 *   --no-type-aware   no type-aware rules and no type check
 *   --dry-run         print the command instead of running it; setting
 *                     STELLA_LINT_DRY_RUN=1 does the same through a package
 *                     script
 *
 * The linter runs in the caller's working directory with the caller's
 * environment. During the native rollout only default-format main checks
 * filter diagnostics. Explicit reporters always get unfiltered output.
 */

import { Result } from "better-result";
import * as v from "valibot";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { GUARD_ROLLOUT_FILES } from "./guard-rollout-policy";
import { guardEnforcesLine } from "./guard-rollouts";
import {
  formatLintCommand,
  lintCommand,
  parseLintArguments,
} from "./lint-command";
import { bunLintDecisions } from "./oxlint-presets/bun-lint-decisions";

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const CRASH_SIGNALS = new Set<string>(["SIGSEGV", "SIGBUS", "SIGABRT"]);
// 128 + SIGABRT(6), SIGBUS(7), SIGSEGV(11): wrapper exit codes when the child dies by crash signal.
const CRASH_EXIT_CODES = new Set<number>([134, 135, 139]);

export type LintRunOutcome = {
  exitCode: number | null;
  signalCode: NodeJS.Signals | number | null;
};

/** True only for fatal native runtime crashes, never for normal lint findings (exit 1). */
export const isRuntimeCrashOutcome = (outcome: LintRunOutcome): boolean =>
  (typeof outcome.signalCode === "string" &&
    CRASH_SIGNALS.has(outcome.signalCode)) ||
  (outcome.exitCode !== null && CRASH_EXIT_CODES.has(outcome.exitCode));

const describeCrash = (outcome: LintRunOutcome): string =>
  outcome.signalCode !== null
    ? `signal ${outcome.signalCode}`
    : `exit ${String(outcome.exitCode)}`;

/**
 * Runs the linter once, retrying a single time if the runtime itself crashes
 * (SIGSEGV/SIGBUS/SIGABRT). Normal lint failures (exit 1) never retry.
 */
export const runWithCrashRetry = async (
  execute: () => Promise<LintRunOutcome>,
  warn: (message: string) => void = (message) => {
    console.error(message);
  },
): Promise<LintRunOutcome> => {
  const first = await execute();
  if (!isRuntimeCrashOutcome(first)) {
    return first;
  }
  warn(
    `::warning::lint: linter terminated by runtime crash (${describeCrash(first)}); retrying once (attempt 2/2)`,
  );
  return await execute();
};

const ROLLOUT = "bun-native-lint";
const nativeCodes = new Set<string>();
for (const [id, { scope }] of bunLintDecisions) {
  // All other test rules were already enforced in bunfig.toml.
  if (
    scope === "off" ||
    (scope === "test" && id !== "bun:test/no-interpolation-in-snapshots")
  ) {
    continue;
  }
  const split = id.lastIndexOf("/");
  const plugin = split === -1 ? "eslint" : id.slice(0, split);
  nativeCodes.add(`${plugin}(${id.slice(split + 1)})`);
}

const lintReport = v.object({
  diagnostics: v.array(
    v.object({
      message: v.string(),
      code: v.optional(v.string()),
      filename: v.pipe(v.string(), v.nonEmpty()),
      severity: v.string(),
      labels: v.array(
        v.object({
          span: v.object({
            line: v.pipe(v.number(), v.integer(), v.minValue(1)),
            column: v.number(),
          }),
        }),
      ),
    }),
  ),
});

export const scopedLintReport = (
  report: unknown,
  enforce = (file: string, line: number) =>
    guardEnforcesLine({ guard: ROLLOUT, file, line }),
) => {
  const parsed = v.safeParse(lintReport, report);
  if (!parsed.success || parsed.output.diagnostics.length === 0) {
    return undefined;
  }
  const messages: string[] = [];
  const deferred = new Map<string, number>();
  for (const { message, code, filename, severity, labels } of parsed.output
    .diagnostics) {
    const span = labels.at(0)?.span;
    if (
      severity === "error" &&
      code !== undefined &&
      nativeCodes.has(code) &&
      span !== undefined &&
      !enforce(filename, span.line)
    ) {
      deferred.set(code, (deferred.get(code) ?? 0) + 1);
      continue;
    }
    const location =
      span === undefined ? filename : `${filename}:${span.line}:${span.column}`;
    const rule = code === undefined ? "" : ` ${code}`;
    messages.push(`${location} ${severity}${rule}: ${message}`);
  }
  return { messages, deferred };
};

const spawnLintOnce = async (
  command: readonly string[],
  env: NodeJS.ProcessEnv,
  rollout: boolean,
): Promise<LintRunOutcome> => {
  const child = Bun.spawn(
    rollout ? [...command, "--format=json"] : [...command],
    {
      env,
      stdin: "inherit",
      stdout: rollout ? "pipe" : "inherit",
      stderr: "inherit",
    },
  );
  const handlers = FORWARDED_SIGNALS.map((signal) => {
    const handler = () => {
      child.kill(signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  try {
    const stdout =
      child.stdout === undefined
        ? undefined
        : await new Response(child.stdout).text();
    await child.exited;
    if (
      stdout !== undefined &&
      child.exitCode === 1 &&
      child.signalCode === null
    ) {
      const report = scopedLintReport(
        Result.try((): unknown => JSON.parse(stdout)).unwrapOr(undefined),
      );
      if (report !== undefined) {
        for (const [code, count] of report.deferred) {
          console.error(`lint rollout: ${code} ${count} on unchanged lines`);
        }
        for (const message of report.messages) {
          console.error(message);
        }
        return {
          exitCode: report.messages.length === 0 ? 0 : 1,
          signalCode: null,
        };
      }
    }
    if (stdout && child.exitCode !== 0) {
      process.stdout.write(stdout);
    }
    return {
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    };
  } finally {
    for (const [signal, handler] of handlers) {
      process.removeListener(signal, handler);
    }
  }
};

if (import.meta.main) {
  const scoped = process.argv[2] === "--files";
  const parsed = parseLintArguments(process.argv.slice(scoped ? 3 : 2));
  if ("error" in parsed) {
    console.error(`lint: ${parsed.error}`);
    process.exit(2);
  }
  const command = lintCommand(parsed.options, parsed.args);
  if (parsed.dryRun || process.env["STELLA_LINT_DRY_RUN"] === "1") {
    console.log(formatLintCommand(command));
    process.exit(0);
  }
  const rollout =
    GUARD_ROLLOUT_FILES[ROLLOUT]?.type === "changed-lines" &&
    (parsed.options.config ?? "main") === "main" &&
    !parsed.args.some((arg) => arg === "-f" || arg.startsWith("--format"));
  const run = async (env: NodeJS.ProcessEnv) =>
    await runWithCrashRetry(
      async () => await spawnLintOnce(command, env, rollout),
    );
  const outcome = scoped
    ? await (
        await import("./generate-tailwind-classes")
      ).withFileLintCache(parsed.args, process.env, run)
    : await run(process.env);
  if (outcome.signalCode !== null) {
    // Die the way the linter did, so a caller sees the same termination.
    process.kill(process.pid, outcome.signalCode);
  }
  process.exit(childExitStatus(outcome));
}

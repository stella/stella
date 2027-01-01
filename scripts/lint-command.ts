/**
 * The linter command every repository lint runs, built in one place.
 *
 * `scripts/lint.ts` is the entry point package and shell scripts call; it
 * starts what `lintCommand` returns. TypeScript callers (the pre-commit fix
 * pass, `lint:changed`, the root-script lint, the design, result-boundary and
 * Tailwind passes) import `lintCommand` directly and spawn the result
 * themselves. This module only builds commands and never starts a process, so
 * offline checks may import it.
 */

import path from "node:path";

// Bun resolves anchored override globs relative to the nested config directory.
// Keep root patterns anchored to the config tree, regardless of the caller's cwd. A
// globstar prefix would also match e.g. apps/api/scripts for scripts/**.
// Treat glob metacharacters in the checkout path as literal characters.
export const lintRootGlob: string = path
  .resolve(import.meta.dirname, "..")
  .split(path.sep)
  .join("/")
  .replace(/[?*[\]{}]/gu, "\\$&");

// Bun's Oxlint config reader keeps the repository's plugin and directive
// semantics. --no-script prevents recursion into the root lint task.
const LINTER = {
  command: ["bun", "lint", "--no-script", "--flavor=oxlint"],
  config: (file: string) => ["-c", file],
  unusedDirectives: "--report-unused-disable-directives-severity=error",
  typeAware: "--type-aware",
  typeCheck: "--type-check",
  fix: "--fix",
} as const;

/** The repository's lint configs, by the name callers pass. */
export const LINT_CONFIGS = {
  main: "oxlint.config.ts",
  design: "lint/design/oxlint.config.ts",
  "result-boundary": "lint/result-boundary/oxlint.config.ts",
  tailwind: "lint/tailwind/oxlint.config.ts",
} as const;
export type LintConfig = keyof typeof LINT_CONFIGS;

/**
 * Which shared flags a run carries:
 * - `check`: the full check every workspace `lint` runs (unused disable
 *   directives are errors, type-aware rules, type check).
 * - `fix`: the `lint:fix` pass (type-aware rules, apply fixes).
 * - `config-only`: only the config; the narrow design, result-boundary and
 *   Tailwind passes run this way.
 */
export type LintMode = "check" | "fix" | "config-only";

export type LintOptions = {
  /** Defaults to `main`. */
  config?: LintConfig;
  configPath?: string;
  /** Defaults to `check` for the main config and `config-only` otherwise. */
  mode?: LintMode;
  /** `false` drops the type-aware rules and the type check. */
  typeAware?: boolean;
  /** `false` keeps the type-aware rules and drops the type check. */
  typeCheck?: boolean;
};

/** The linter command for one run: shared flags, then `args` in order. */
export const lintCommand = (
  {
    config = "main",
    configPath = LINT_CONFIGS[config],
    mode = config === "main" ? "check" : "config-only",
    typeAware = true,
    typeCheck = true,
  }: LintOptions = {},
  args: readonly string[] = [],
): string[] => {
  const runsTypeAware = mode !== "config-only" && typeAware;
  return [
    ...LINTER.command,
    ...LINTER.config(configPath),
    ...(mode === "check" ? [LINTER.unusedDirectives] : []),
    ...(runsTypeAware ? [LINTER.typeAware] : []),
    ...(runsTypeAware && mode === "check" && typeCheck
      ? [LINTER.typeCheck]
      : []),
    ...(mode === "fix" ? [LINTER.fix] : []),
    ...args,
  ];
};

const isLintConfig = (name: string): name is LintConfig =>
  Object.hasOwn(LINT_CONFIGS, name);

export type LintInvocation = {
  options: LintOptions;
  args: string[];
  dryRun: boolean;
};

/** Splits the leading entry options from the arguments the linter gets. */
export const parseLintArguments = (
  argv: readonly string[],
): LintInvocation | { error: string } => {
  const options: LintOptions = {};
  let dryRun = false;
  let index = 0;
  for (; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--") {
      index += 1;
      break;
    }
    if (argument.startsWith("--config=")) {
      const name = argument.slice("--config=".length);
      if (!isLintConfig(name)) {
        return {
          error: `unknown lint config "${name}"; expected one of ${Object.keys(LINT_CONFIGS).join(", ")}`,
        };
      }
      options.config = name;
    } else if (argument === "--fix") {
      options.mode = "fix";
    } else if (argument === "--no-type-check") {
      options.typeCheck = false;
    } else if (argument === "--no-type-aware") {
      options.typeAware = false;
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else {
      break;
    }
  }
  return { options, args: argv.slice(index), dryRun };
};

const SHELL_SAFE = /^[\w@%+=:,./-]+$/u;
const shellQuote = (part: string) =>
  SHELL_SAFE.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`;

/** The command as one shell line, the form `--dry-run` prints. */
export const formatLintCommand = (command: readonly string[]): string =>
  command.map(shellQuote).join(" ");

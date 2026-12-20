import { panic } from "better-result";
import { realpathSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { chunk } from "@stll/concurrency/chunk";

import { repoRelativePath } from "../packages/portable-path/src/index.ts";
import { guardCandidatePaths, guardEnforcesLine } from "./guard-rollouts";
import { isChangedLintPath } from "./lint-paths";

const GUARD = "bun-native-lint";
const BATCH_SIZE = 256;
export const nativeRules = [
  "bun/no-negative-repeat-count",
  "bun/jsx-no-forbidden-nesting",
  "bun/no-array-just-to-count",
  "bun/no-unhandled-emitter-errors",
  "bun/no-eager-native-addon",
  "bun/fast-check-no-unseeded-random",
  "bun:test/no-interpolation-in-snapshots",
] as const;

const reportSchema = v.array(
  v.object({
    filePath: v.string(),
    messages: v.array(
      v.object({
        ruleId: v.nullable(v.string()),
        message: v.string(),
        line: v.optional(v.number()),
        column: v.optional(v.number()),
      }),
    ),
  }),
);

// Keep this pass independent of Oxlint's JS plugins and type checker.
export const nativeDiagnostics = (
  files: readonly string[],
  cwd = process.cwd(),
) => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "lint",
      "--no-script",
      "--no-config-lookup",
      "--ext",
      ".ts,.tsx,.mts,.cts,.jsx",
      "--parser",
      "@typescript-eslint/parser",
      "--no-ignore",
      "--report-unused-disable-directives-severity=off",
      "--no-type-aware",
      "--threads=2",
      "--format=json",
      ...nativeRules.flatMap((rule) => ["--rule", `${rule}: error`]),
      "--",
      ...files,
    ],
    { cwd, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.signalCode || (result.exitCode !== 0 && result.exitCode !== 1)) {
    panic(`Bun lint failed: ${result.stderr.toString()}`);
  }
  const reports = v.parse(reportSchema, JSON.parse(result.stdout.toString()));
  const root = realpathSync(cwd);
  const pending = new Set(files.map((file) => path.resolve(root, file)));
  const diagnostics = reports.flatMap(({ filePath, messages }) => {
    if (!pending.delete(filePath)) {
      panic(`Unexpected Bun lint result: ${filePath}`);
    }
    return messages.map(({ ruleId, message, line, column }) => {
      if (ruleId === null || line === undefined || column === undefined) {
        return panic(`Bun could not lint ${filePath}: ${message}`);
      }
      return { file: filePath, line, column, ruleId, message };
    });
  });
  if (pending.size > 0 || (result.exitCode === 1 && diagnostics.length === 0)) {
    panic(
      `Incomplete Bun lint result: ${[...pending].join(", ")} ${result.stderr.toString()}`,
    );
  }
  return diagnostics;
};

if (import.meta.main) {
  const files = guardCandidatePaths(GUARD).filter(
    (file) =>
      !file.startsWith(".oxlint-plugins/__fixtures__/") &&
      isChangedLintPath(file),
  );
  for (const batch of chunk(files, BATCH_SIZE)) {
    for (const { file, line, column, ruleId, message } of nativeDiagnostics(
      batch,
    )) {
      if (guardEnforcesLine({ guard: GUARD, file, line })) {
        process.stderr.write(
          `${repoRelativePath(process.cwd(), file)}:${line}:${column} ${ruleId} ${message}\n`,
        );
        process.exitCode = 1;
      }
    }
  }
}

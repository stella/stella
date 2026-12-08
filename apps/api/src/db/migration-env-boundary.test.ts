import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { repoRelativePath } from "@stll/portable-path";

/**
 * The migration entrypoints never import an application env module eagerly.
 *
 * `env-base.ts` and `env.ts` validate the whole application environment when
 * they are evaluated, and the migrate task runs with the database settings
 * only, so a static import chain from a migration entrypoint to either of them
 * fails every migration. `migrate-environment.test.ts` proves the entrypoints
 * load; this rule names the chain, so a module the migrations import (an
 * aggregate locker, a registered repair's helpers) cannot pull in the logger
 * or a storage client without the failure saying through which imports.
 *
 * Only static imports are followed: a dynamic import is evaluated when the
 * code that awaits it runs, which the runtime proof covers.
 */
const SRC = nodePath.resolve(import.meta.dir, "..");

const MIGRATION_ENTRYPOINTS = [
  "db/migrate.ts",
  "db/migration-runner.ts",
  "db/online-migrations.ts",
] as const;

const APPLICATION_ENV_MODULES = ["env-base.ts", "env.ts"] as const;

const transpiler = new Bun.Transpiler({ loader: "ts" });

const resolveRepositoryImport = (
  from: string,
  specifier: string,
): string | null => {
  let base: string;
  if (specifier.startsWith("@/api/")) {
    base = nodePath.join(SRC, specifier.slice("@/api/".length));
  } else if (specifier.startsWith(".")) {
    base = nodePath.resolve(nodePath.dirname(from), specifier);
  } else {
    return null;
  }
  for (const candidate of [
    base,
    `${base}.ts`,
    nodePath.join(base, "index.ts"),
  ]) {
    if (candidate.endsWith(".ts") && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
};

const staticImports = (file: string): string[] =>
  transpiler
    .scanImports(readFileSync(file, "utf-8"))
    .filter(({ kind }) => kind === "import-statement")
    .flatMap(({ path }) => {
      const resolved = resolveRepositoryImport(file, path);
      return resolved === null ? [] : [resolved];
    });

/** The shortest static import chain from `entry` to `target`, or null. */
const staticChain = (entry: string, target: string): string[] | null => {
  const start = nodePath.join(SRC, entry);
  const goal = nodePath.join(SRC, target);
  const previous = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  // `for...of` visits the modules appended while it runs: a breadth-first walk.
  for (const current of queue) {
    if (current === goal) {
      break;
    }
    for (const next of staticImports(current)) {
      if (!previous.has(next)) {
        previous.set(next, current);
        queue.push(next);
      }
    }
  }
  if (!previous.has(goal)) {
    return null;
  }
  const chain: string[] = [];
  for (
    let at: string | null = goal;
    at !== null;
    at = previous.get(at) ?? null
  ) {
    chain.unshift(repoRelativePath(SRC, at));
  }
  return chain;
};

test.each(
  MIGRATION_ENTRYPOINTS.flatMap((entry) =>
    APPLICATION_ENV_MODULES.map((envModule) => [entry, envModule] as const),
  ),
)("%s imports %s through no static chain", (entry, envModule) => {
  expect(staticChain(entry, envModule)).toBeNull();
});

test("the walk follows static chains to an application env module", () => {
  // The logger reaches the application environment through its exporter
  // setup, so a walk that misses this chain proves nothing above.
  expect(staticChain("lib/observability/logger.ts", "env-base.ts")).toEqual([
    "lib/observability/logger.ts",
    "lib/observability/otel.ts",
    "env-base.ts",
  ]);
});

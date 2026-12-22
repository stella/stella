import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { repoRelativePath } from "@stll/portable-path";

/**
 * The migration entrypoints never import an application env module eagerly.
 *
 * Every env module (`env-base.ts`, `env.ts`, each worker's) validates its
 * settings when it is evaluated, and the migrate task runs with the database
 * settings only, so a static import chain from a migration entrypoint to any
 * env module other than the database's own fails every migration. `migrate-environment.test.ts` proves the entrypoints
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

/** The env modules the migrate task's settings satisfy: the database's own. */
const DATABASE_ENV_MODULES = ["env-db-load-gate.ts", "env-db-timeouts.ts"];

/** Every top-level env module that validates its settings on evaluation. */
const VALIDATING_ENV_MODULES = readdirSync(SRC)
  .filter((file) => /^env[\w-]*\.ts$/u.test(file) && !file.endsWith(".test.ts"))
  .filter((file) => {
    const content = readFileSync(nodePath.join(SRC, file), "utf-8");
    return (
      content.includes("createServerEnv(") ||
      content.includes("createClientEnv(")
    );
  })
  .toSorted();

const APPLICATION_ENV_MODULES = VALIDATING_ENV_MODULES.filter(
  (file) => !DATABASE_ENV_MODULES.includes(file),
);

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

test("the rule covers every validating env module but the database's own", () => {
  // A database env module that stops validating, or is renamed, must leave
  // this list rather than silently exempt nothing; the application ones must
  // include the two that hold the whole environment.
  for (const file of DATABASE_ENV_MODULES) {
    expect(VALIDATING_ENV_MODULES).toContain(file);
  }
  expect(APPLICATION_ENV_MODULES).toEqual(
    expect.arrayContaining(["env-base.ts", "env.ts"]),
  );
});

test("the walk follows static chains to an application env module", () => {
  // The logger reaches a validating environment through its exporter setup,
  // so a walk that misses this chain proves nothing above.
  expect(
    staticChain("lib/observability/logger.ts", "env-telemetry.ts"),
  ).toEqual([
    "lib/observability/logger.ts",
    "lib/observability/otel.ts",
    "env-telemetry.ts",
  ]);
});

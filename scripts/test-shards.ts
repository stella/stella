#!/usr/bin/env bun

// Prints the Turbo filter arguments that restrict a `test` run to one CI shard.
//
// The `test` task is the longest step in CI, so it runs as a matrix of shards
// (ci-tests in .github/workflows/ci.yml) instead of one serial job; within the
// api shard, apps/api/scripts/run-tests.ts runs batches in parallel lanes sized
// to the runner's cores and memory. A shard is expressed as an exclusion of every package it
// does not own, because Turbo unions positive filters and subtracts negative
// ones: adding `--filter=@stll/web` to the scope filters that
// scripts/test-scope.ts prints would widen the run, while `--filter=!@stll/web`
// narrows it. That keeps the affected scoping intact per shard.
//
//   bun run test -- --concurrency=2 \
//     $(bun scripts/test-scope.ts --base origin/main) \
//     $(bun scripts/test-shards.ts --filters web)
//
// The exclusions are derived from the live workspace, not a committed list, so
// a package added to apps/ or packages/ joins the complement shard on its own
// and cannot fall out of CI unnoticed. scripts/test-shards.test.ts proves the
// shard families partition every package that has a `test` script.

import { panic } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { API_TEST_SHARD_IDS, isApiTestShardId } from "./api-test-shard-plan";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WORKSPACE_ROOTS = ["apps", "packages"] as const;

export const TEST_SHARD_IDS = [
  "api-1",
  "api-2",
  "api-3",
  "api-4",
  "api-5",
  "api-6",
  "api-7",
  "api-8",
  "api-9",
  "api-10",
  "api-11",
  "api-12",
  "rest",
  "web",
] as const;
export type TestShardId = (typeof TEST_SHARD_IDS)[number];

// Each shard runs on its own runner so rest, web, and api shards overlap.
export const TEST_JOB_SHARDS = {
  "api-1": ["api-1"],
  "api-2": ["api-2"],
  "api-3": ["api-3"],
  "api-4": ["api-4"],
  "api-5": ["api-5"],
  "api-6": ["api-6"],
  "api-7": ["api-7"],
  "api-8": ["api-8"],
  "api-9": ["api-9"],
  "api-10": ["api-10"],
  "api-11": ["api-11"],
  "api-12": ["api-12"],
  rest: ["rest"],
  web: ["web"],
} as const satisfies Record<string, readonly TestShardId[]>;

/**
 * The packages each shard owns. `null` marks the complement shard: it runs
 * every package no other shard names, so adding a package needs no edit here.
 * apps/api and apps/web own a shard each because they carry by far the longest
 * suites; splitting them off is what shortens the critical path.
 */
export const TEST_SHARD_PACKAGES = {
  "api-1": ["@stll/api"],
  "api-2": ["@stll/api"],
  "api-3": ["@stll/api"],
  "api-4": ["@stll/api"],
  "api-5": ["@stll/api"],
  "api-6": ["@stll/api"],
  "api-7": ["@stll/api"],
  "api-8": ["@stll/api"],
  "api-9": ["@stll/api"],
  "api-10": ["@stll/api"],
  "api-11": ["@stll/api"],
  "api-12": ["@stll/api"],
  rest: null,
  web: ["@stll/web"],
} as const satisfies Record<TestShardId, readonly string[] | null>;

type WorkspacePackage = {
  readonly name: string;
  readonly hasTestScript: boolean;
  readonly scripts: ReadonlySet<string>;
};

type PackageManifest = {
  name?: unknown;
  scripts?: Record<string, unknown>;
};

export const workspacePackages = (): readonly WorkspacePackage[] =>
  WORKSPACE_ROOTS.flatMap((workspaceRoot) =>
    readdirSync(path.join(REPO_ROOT, workspaceRoot), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name: directory }) => {
        const manifestPath = path.join(
          REPO_ROOT,
          workspaceRoot,
          directory,
          "package.json",
        );
        const manifest: PackageManifest = JSON.parse(
          readFileSync(manifestPath, "utf-8"),
        );
        const { name } = manifest;
        if (typeof name !== "string") {
          panic(`${manifestPath} has no package name`);
        }
        const scripts = new Set(Object.keys(manifest.scripts ?? {}));
        return [{ hasTestScript: scripts.has("test"), name, scripts }];
      }),
  );

const namedShardPackages = (): ReadonlySet<string> =>
  new Set(Object.values(TEST_SHARD_PACKAGES).flatMap((names) => names ?? []));

export const shardPackages = ({
  packageNames,
  shard,
}: {
  readonly packageNames: readonly string[];
  readonly shard: TestShardId;
}): readonly string[] => {
  const owned = TEST_SHARD_PACKAGES[shard];
  if (owned !== null) {
    return owned;
  }
  const named = namedShardPackages();
  return packageNames.filter((name) => !named.has(name));
};

export const shardFilters = ({
  packageNames,
  shard,
}: {
  readonly packageNames: readonly string[];
  readonly shard: TestShardId;
}): readonly string[] => {
  const owned = new Set(shardPackages({ packageNames, shard }));
  return packageNames
    .filter((name) => !owned.has(name))
    .toSorted()
    .map((name) => `--filter=!${name}`);
};

export const apiShardValue = (
  shard: TestShardId,
  count: number = API_TEST_SHARD_IDS.length,
): string => {
  const apiShards = API_TEST_SHARD_IDS;
  if (!isApiTestShardId(shard)) {
    return "";
  }
  if (!Number.isSafeInteger(count) || count < 1 || count > apiShards.length) {
    panic("Invalid API test shard count");
  }
  const index = apiShards.indexOf(shard);
  if (index >= count) {
    panic("API shard is outside the planned shard count");
  }
  return `${index + 1}/${count}`;
};

const parseShard = (args: readonly string[]): TestShardId => {
  const [flag, value] = args;
  if (
    (flag !== "--filters" &&
      flag !== "--api-shard" &&
      flag !== "--verify-output") ||
    value === undefined ||
    args.length !== (flag === "--verify-output" ? 4 : 2)
  ) {
    panic(
      "Usage: bun scripts/test-shards.ts <--filters|--api-shard> <shard>, or --verify-output <shard> <turbo-plan.json> <test-output.log>",
    );
  }
  const shard = TEST_SHARD_IDS.find((id) => id === value);
  if (shard === undefined) {
    panic(
      `Unknown test shard "${value}". Known shards: ${TEST_SHARD_IDS.join(", ")}`,
    );
  }
  return shard;
};

type AssertApiShardExecutedOptions = {
  shard: TestShardId;
  taskIds: readonly string[];
  output: string;
  count?: number;
};

export const assertApiShardExecuted = ({
  shard,
  taskIds,
  output,
  count = API_TEST_SHARD_IDS.length,
}: AssertApiShardExecutedOptions): void => {
  const value = apiShardValue(shard, count);
  if (value === "" || !taskIds.includes("@stll/api#test")) {
    return;
  }
  const marker = new RegExp(
    `API test shard ${value}: [1-9]\\d*/[1-9]\\d* files`,
    "u",
  );
  if (!marker.test(output)) {
    panic(`${shard} ran no API test files despite API being in scope`);
  }
};

const TEAR_RUNNER = "../../scripts/run-tear.ts";

/**
 * The Tear models the API's `test:tear` script names. The workspace test
 * gating check fails when the script leaves out a model.
 */
export const apiTearModels = (): readonly string[] => {
  const manifest: PackageManifest = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "apps/api/package.json"), "utf-8"),
  );
  const words = String(manifest.scripts?.["test:tear"]).split(/\s+/u);
  const runner = words.indexOf(TEAR_RUNNER);
  return runner === -1 ? [] : words.slice(runner + 1);
};

type AssertApiModelsExecutedOptions = Pick<
  AssertApiShardExecutedOptions,
  "shard" | "taskIds" | "output"
> & { models: readonly string[] };

/**
 * Verify the first shard when it owns the models. The queue host checks the same proof.
 */
export const assertApiModelsExecuted = ({
  shard,
  taskIds,
  output,
  models,
}: AssertApiModelsExecutedOptions): void => {
  if (shard !== API_TEST_SHARD_IDS[0] || !taskIds.includes("@stll/api#test")) {
    return;
  }
  assertTearLog(shard, output, models);
};

const assertTearLog = (
  shard: string,
  output: string,
  models: readonly string[],
) => {
  const passed = new Set(
    [
      ...Bun.stripANSI(output).matchAll(
        /^@stll\/api:test:tear: PASS test \S+ \((?<file>[^)]+)\) \S+ (?<runs>[1-9]\d*)\/\k<runs> passed, 0 failed/gmu,
      ),
    ].map(({ groups }) => groups?.["file"]),
  );
  const missing = models.filter((model) => !passed.has(model));
  if (models.length === 0 || missing.length > 0) {
    panic(
      `${shard} did not run every API Tear model: ${missing.join(", ") || "none was found"}`,
    );
  }
};

const TASK_WARNING = /^\S+:test: (::warning title=.+)$/gmu;

/**
 * The warnings the test tasks printed. Turbo puts the task's name in front of
 * every line, and GitHub Actions reads a workflow command only at the start of
 * one, so each is printed again without the name.
 */
export const taskWarnings = (output: string): readonly string[] => [
  ...new Set(
    [...Bun.stripANSI(output).matchAll(TASK_WARNING)].flatMap(
      ([, warning]) => warning ?? [],
    ),
  ),
];

if (import.meta.main && process.argv[2] === "--verify-tear") {
  const output = readFileSync(
    process.argv[3] ?? panic("Missing Tear output"),
    "utf-8",
  );
  assertTearLog("code-quality-api (lib)", output, apiTearModels());
} else if (import.meta.main) {
  const shard = parseShard(process.argv.slice(2));
  const count = Number(
    process.env["API_TEST_SHARD_COUNT"] || API_TEST_SHARD_IDS.length,
  );
  if (process.argv[2] === "--verify-output") {
    const plan: { tasks: { taskId: string }[] } = JSON.parse(
      readFileSync(process.argv[4] ?? panic("Missing Turbo plan"), "utf-8"),
    );
    const output = readFileSync(
      process.argv[5] ?? panic("Missing test output"),
      "utf-8",
    );
    for (const warning of taskWarnings(output)) {
      process.stdout.write(`${warning}\n`);
    }
    const taskIds = plan.tasks.map(({ taskId }) => taskId);
    assertApiShardExecuted({ shard, count, taskIds, output });
    if (process.env["API_TEAR_MODELS"] !== "other-shard") {
      assertApiModelsExecuted({
        shard,
        taskIds,
        output,
        models: apiTearModels(),
      });
    }
  } else {
    process.stdout.write(
      process.argv[2] === "--api-shard"
        ? `${apiShardValue(shard, count)}\n`
        : `${shardFilters({
            packageNames: workspacePackages().map(({ name }) => name),
            shard,
          }).join(" ")}\n`,
    );
  }
}

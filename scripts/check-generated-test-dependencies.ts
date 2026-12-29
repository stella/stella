#!/usr/bin/env bun

// Guard: a test task that loads another task's output must depend on that task.
//
// Generated modules are ignored by Git, so a fresh checkout has none of them.
// Turbo orders tasks by `dependsOn` alone: a test that imports a generated
// module, however far away, fails on a fresh checkout unless its task depends
// on the task that declares the module as an output. When some other task
// happens to write the file too, the gap stays hidden until that task is
// restored from the cache instead of run.
//
// The guard follows the imports of every package's tests, including modules a
// test names by path (`new URL("../x.ts", import.meta.url)`) and imports whose
// file is not there yet, and compares the outputs they end at with the task's
// transitive `dependsOn`.
//
//   bun scripts/check-generated-test-dependencies.ts

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";
import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { failCheck } from "../packages/scripts/src/check-failure";
import { buildImportGraph } from "./api-test-impact";
import { readWorkspaces, type Workspace } from "./check-test-input-coverage";
import { readTurboTasks, type TurboTask } from "./test-input-readers";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

type GeneratedTestDependencyOptions = {
  readonly root: string;
  readonly tasks: Readonly<Record<string, TurboTask>>;
  readonly workspaces: readonly Workspace[];
};

/** The test tasks and the files each of them runs. */
const TEST_TASKS = [
  { script: "test", glob: "**/*.test.{ts,tsx}", runs: () => true },
  {
    script: "test:property",
    glob: "**/*.test.{ts,tsx}",
    // The scripts select their files by the same text.
    runs: (source: string) => /fc\.assert|assertProperty/u.test(source),
  },
  { script: "test:tear", glob: "**/*.tear.ts", runs: () => true },
] as const;

const IGNORED_TEST_PATH =
  /(?:^|\/)(?:node_modules|dist|build|\.cache|\.turbo)\//u;
const SOURCE_EXTENSIONS = ["", ".ts", ".tsx", ".js", ".json", "/index.ts"];
/** A module named by its path from the file that loads it. */
const MODULE_URL =
  /\bnew URL\(\s*["'`](\.[^"'`]*\.[cm]?[jt]sx?)["'`]\s*,\s*import\.meta\.url/gu;

const taskOwner = (task: string) => {
  const separator = task.indexOf("#");
  return {
    packageName: task.slice(0, separator),
    script: task.slice(separator + 1),
  };
};

/**
 * Finds the tasks that declare a repository file as their output. A task every
 * package shares counts for each one with that script and no entry of its own.
 */
const outputOwners = ({
  tasks,
  workspaces,
}: Pick<GeneratedTestDependencyOptions, "tasks" | "workspaces">) => {
  const files = new Map<string, string[]>();
  const globs: { glob: Bun.Glob; task: string }[] = [];
  const excluded = new Map<string, Bun.Glob[]>();
  const addOutputs = (
    task: string,
    dir: string,
    outputs: readonly string[],
  ) => {
    for (const output of outputs) {
      if (output.startsWith("!")) {
        const glob = new Bun.Glob(path.posix.join(dir, output.slice(1)));
        excluded.set(task, [...(excluded.get(task) ?? []), glob]);
        continue;
      }
      const file = path.posix.join(dir, output);
      if (/[*?[{]/u.test(file)) {
        globs.push({ glob: new Bun.Glob(file), task });
      } else {
        files.set(file, [...(files.get(file) ?? []), task]);
      }
    }
  };
  for (const [task, { outputs }] of Object.entries(tasks)) {
    if (task.includes("#")) {
      const { packageName } = taskOwner(task);
      const owner = workspaces.find(({ name }) => name === packageName);
      if (owner !== undefined) {
        addOutputs(task, owner.dir, outputs);
      }
      continue;
    }
    for (const { dir, name, scripts } of workspaces) {
      const own = `${name}#${task}`;
      if (scripts.includes(task) && tasks[own] === undefined) {
        addOutputs(own, dir, outputs);
      }
    }
  }
  return (file: string): readonly string[] =>
    [
      ...(files.get(file) ?? []),
      ...globs.filter(({ glob }) => glob.match(file)).map(({ task }) => task),
    ].filter((task) => !excluded.get(task)?.some((glob) => glob.match(file)));
};

/** Every task Turbo finishes before `task`, by package and script. */
const precedingTasks = (
  task: string,
  {
    tasks,
    workspaces,
  }: Pick<GeneratedTestDependencyOptions, "tasks" | "workspaces">,
): ReadonlySet<string> => {
  const byName = new Map(workspaces.map((entry) => [entry.name, entry]));
  const seen = new Set<string>();
  const queue = [task];
  while (queue.length > 0) {
    const next = queue.pop();
    if (next === undefined || seen.has(next)) {
      continue;
    }
    seen.add(next);
    const { packageName, script } = taskOwner(next);
    for (const dependency of (tasks[next] ?? tasks[script])?.dependsOn ?? []) {
      if (dependency.startsWith("^")) {
        pushEach(
          queue,
          (byName.get(packageName)?.dependencies ?? []).map(
            (name) => `${name}#${dependency.slice(1)}`,
          ),
        );
      } else {
        queue.push(
          dependency.includes("#")
            ? dependency
            : `${packageName}#${dependency}`,
        );
      }
    }
  }
  return seen;
};

/**
 * The modules a file loads, whether or not they exist yet. One graph per round
 * of modules that are only named by path.
 */
const moduleLoads = (root: string, starts: readonly string[]) => {
  const loads = new Map<string, readonly string[]>();
  const named = (file: string) =>
    [...readFileSync(path.join(root, file), "utf-8").matchAll(MODULE_URL)]
      .map(([, specifier = ""]) =>
        path.resolve(root, path.dirname(file), specifier),
      )
      .filter((target) => isPathInside(root, target))
      .map((target) => repoRelativePath(root, target));
  /** Repository paths an import without a file may stand for. */
  const absent = (file: string, specifier: string) => {
    if (specifier.startsWith(".")) {
      return [path.posix.join(path.posix.dirname(file), specifier)];
    }
    const [scope = "", name = ""] = file.split("/");
    return specifier.startsWith("@/")
      ? [path.posix.join(scope, name, "src", specifier.slice(2))]
      : [];
  };
  let pending = [...starts];
  while (pending.length > 0) {
    const graph = buildImportGraph(root, pending);
    const files = new Set<string>();
    for (const start of pending) {
      for (const file of graph.closure(start)) {
        files.add(file);
      }
    }
    pending = [];
    for (const file of files) {
      if (loads.has(file)) {
        continue;
      }
      const byPath = graph.computedImports.has(file) ? named(file) : [];
      const missing = (graph.unresolved.get(file) ?? []).flatMap(
        ({ specifier, target }) =>
          target === undefined ? absent(file, specifier) : [target],
      );
      loads.set(file, [
        ...graph.dependencies(file),
        ...byPath,
        ...missing.flatMap((base) =>
          SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
        ),
      ]);
      // A file that is not there yet still counts as loaded.
      pushEach(
        pending,
        byPath.filter((target) => existsSync(path.join(root, target))),
      );
    }
    pending = pending.filter((file) => !loads.has(file));
  }
  return loads;
};

const missingGeneratedTestDependencies = ({
  root,
  tasks,
  workspaces,
}: GeneratedTestDependencyOptions): readonly string[] => {
  const suites = workspaces.flatMap(({ dir, name, scripts }) =>
    TEST_TASKS.flatMap(({ glob, runs, script }) => {
      const task = `${name}#${script}`;
      if (
        !scripts.includes(script) ||
        (tasks[task] === undefined && tasks[script] === undefined)
      ) {
        return [];
      }
      const files = [
        ...new Bun.Glob(glob).scanSync({
          cwd: path.join(root, dir),
          onlyFiles: true,
        }),
      ]
        .filter((file) => !IGNORED_TEST_PATH.test(file))
        .map((file) => `${dir}/${file}`)
        .filter((file) => runs(readFileSync(path.join(root, file), "utf-8")))
        .toSorted();
      return files.length === 0 ? [] : [{ files, task }];
    }),
  );
  const loads = moduleLoads(root, [
    ...new Set(suites.flatMap(({ files }) => files)),
  ]);
  const ownersOf = outputOwners({ tasks, workspaces });
  const errors: string[] = [];
  for (const { files, task } of suites) {
    const before = precedingTasks(task, { tasks, workspaces });
    const reached = new Set(files);
    const importer = new Map<string, string>();
    const reported = new Set<string>();
    // A set visits what is added to it while it is walked.
    for (const file of reached) {
      const owners = ownersOf(file);
      const [owner] = owners;
      if (owner !== undefined) {
        // What a generated module loads is its generator's concern.
        if (
          !owners.some((entry) => before.has(entry)) &&
          !reported.has(owner)
        ) {
          reported.add(owner);
          const chain = [file];
          for (
            let from = importer.get(file);
            from !== undefined;
            from = importer.get(from)
          ) {
            chain.push(from);
          }
          errors.push(
            `${task} loads ${file}, an output of ${owners.join(" and ")}, but depends on no task that makes it.\n` +
              `    ${chain.toReversed().join(" -> ")}\n` +
              `    Fix: add the task that generates it to "${task}".dependsOn in turbo.json.`,
          );
        }
        continue;
      }
      for (const target of loads.get(file) ?? []) {
        if (!reached.has(target)) {
          reached.add(target);
          importer.set(target, file);
        }
      }
    }
  }
  return errors;
};

/** Generated files a test task loads without waiting for their task. */
export const checkGeneratedTestDependencies = (
  root: string,
): readonly string[] =>
  missingGeneratedTestDependencies({
    root,
    tasks: readTurboTasks(root),
    workspaces: readWorkspaces(root),
  });

const main = (): number => {
  const errors = checkGeneratedTestDependencies(REPO_ROOT);
  if (errors.length > 0) {
    return failCheck({
      check: "check-generated-test-dependencies",
      summary: `${errors.length} test task(s) load a generated file without depending on its task`,
      details: errors,
      remediation:
        "Add the task that generates the file to the test task's `dependsOn` in turbo.json.",
      rerunCommand: "bun run check:test-input-coverage",
    });
  }
  console.log(
    "generated test dependencies: OK (every generated file a test loads has its task before it).",
  );
  return 0;
};

if (import.meta.main) {
  process.exit(main());
}

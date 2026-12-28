import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cacheArtifactPaths } from "oxlint-tailwindcss";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  keptSnapshots,
  parseCollectedClasses,
  pluginProgressPrefix,
  progressTailLines,
  runLintPass,
  tailwindEntryPoints,
  withFileLintCache,
} from "./generate-tailwind-classes";

test("a lint pass's large report is read while the pass runs", async () => {
  const size = 16 * 1024 * 1024;
  const { exitCode, stdout } = await runLintPass(
    [
      process.execPath,
      "-e",
      `process.stdout.write("x".repeat(${size})); process.exitCode = 1;`,
    ],
    { env: process.env, pass: "test" },
  );
  expect(exitCode).toBe(1);
  expect(stdout.length).toBe(size);
});

test("a stalled lint pass is stopped and fails generation, naming the pass", async () => {
  // real-time: the pass must be stopped by its own timeout.
  const rejection = await rejectionOf(
    runLintPass([process.execPath, "-e", "setInterval(() => {}, 1000);"], {
      env: process.env,
      pass: "stalled test",
      timeoutMs: 200,
    }),
  );
  const message = rejection instanceof Error ? rejection.message : "";
  expect(message).toContain(
    "Tailwind cache generation (scripts/generate-tailwind-classes.ts --write): the stalled test oxlint pass was still running after 0.2 s and was stopped. It had written 0 bytes of its report, and its ",
  );
});

test.skipIf(process.platform !== "linux")(
  "a stall message names what the stopped pass's threads were waiting in",
  async () => {
    // real-time: the pass must be stopped by its own timeout.
    const rejection = await rejectionOf(
      runLintPass(
        [
          process.execPath,
          "-e",
          "process.stdout.write('{'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
        ],
        { env: process.env, pass: "blocked test", timeoutMs: 1000 },
      ),
    );
    const message = rejection instanceof Error ? rejection.message : "";
    expect(message).toContain("It had written 1 bytes of its report");
    // The main thread sleeps in Atomics.wait; the kernel shows it as S.
    expect(message).toMatch(/its \d+ threads were \d+x .* S/u);
  },
);

test("collected classes are deduplicated and sorted by stylesheet", () => {
  expect([
    ...parseCollectedClasses(
      [
        JSON.stringify({ cssPath: "/b.css", classes: ["w-[2px]", "p-4"] }),
        JSON.stringify({ cssPath: "/a.css", classes: ["flex"] }),
        "",
        JSON.stringify({ cssPath: "/b.css", classes: ["p-4", "m-[3px]"] }),
      ].join("\n"),
    ),
  ]).toEqual([
    ["/a.css", ["flex"]],
    ["/b.css", ["m-[3px]", "p-4", "w-[2px]"]],
  ]);
  expect(parseCollectedClasses("").size).toBe(0);
});

test("a stalled lint pass reports its last plugin progress and the cache directory", async () => {
  const cacheDirectory = await mkdtemp(path.join(tmpdir(), "tailwind-stall-"));
  try {
    await writeFile(path.join(cacheDirectory, "snapshot.lock"), "");
    // A pass that logs more progress than the tail keeps, then hangs.
    const script = [
      `for (let i = 0; i < ${progressTailLines + 5}; i++) console.error("${pluginProgressPrefix} file " + i);`,
      `console.error("not plugin progress");`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const rejection = await rejectionOf(
      runLintPass([process.execPath, "-e", script], {
        env: { ...process.env, OXLINT_TAILWINDCSS_CACHE_DIR: cacheDirectory },
        pass: "stalled test",
        timeoutMs: 1000,
      }),
    );
    const message = rejection instanceof Error ? rejection.message : "";
    // The message also quotes the command, which here is the script itself,
    // so the progress assertions read only the section between the headings.
    const heading = `Last plugin progress (${progressTailLines} lines):\n`;
    expect(message).toContain(heading);
    const progress = message
      .slice(message.indexOf(heading) + heading.length)
      .split("\nCache directory:\n")[0]
      ?.split("\n");
    expect(progress).toHaveLength(progressTailLines);
    expect(progress?.at(0)).toBe(`${pluginProgressPrefix} file 5`);
    expect(progress?.at(-1)).toBe(
      `${pluginProgressPrefix} file ${progressTailLines + 4}`,
    );
    expect(progress).not.toContain("not plugin progress");
    expect(message).toContain("Cache directory:\nsnapshot.lock 0 bytes");
  } finally {
    await rm(cacheDirectory, { recursive: true, force: true });
  }
});

const turboTasks = v.object({
  tasks: v.record(
    v.string(),
    v.looseObject({ dependsOn: v.optional(v.array(v.string()), []) }),
  ),
});
const repositoryRoot = path.resolve(import.meta.dirname, "..");

test("only workspaces the Tailwind rules lint wait for the Tailwind cache", async () => {
  const { tasks } = v.parse(
    turboTasks,
    Bun.JSONC.parse(
      await readFile(path.join(repositoryRoot, "turbo.json"), "utf-8"),
    ),
  );
  const tailwindWorkspaces = await Promise.all(
    [...new Set(tailwindEntryPoints.map(({ root }) => root))].map(
      async (root) =>
        v.parse(
          v.object({ name: v.string() }),
          JSON.parse(
            await readFile(
              path.join(repositoryRoot, root, "package.json"),
              "utf-8",
            ),
          ),
        ).name,
    ),
  );
  const generation = "//#generate:tailwind-cache";
  // Waiting on generation directly would put its hash, and so every Tailwind
  // source, into every lint that has no Tailwind rules.
  expect(
    Object.entries(tasks)
      .filter(([, { dependsOn }]) => dependsOn.includes(generation))
      .map(([taskId]) => taskId)
      .toSorted(),
  ).toEqual(
    tailwindWorkspaces.map((name) => `${name}#tailwind-cache`).toSorted(),
  );
  expect(tasks["tailwind-cache"]?.dependsOn).toEqual([]);
  expect(tasks["lint"]?.dependsOn).toContain("tailwind-cache");
  // A workspace lint override replaces the shared lint definition, so it has
  // to name its workspace's cache node itself.
  for (const name of tailwindWorkspaces) {
    const override = tasks[`${name}#lint`];
    if (override !== undefined) {
      expect(override.dependsOn, name).toContain("tailwind-cache");
    }
  }
});

test("cold file lint isolates one design system and cleans up even on failure", async () => {
  const empty = await mkdtemp(path.join(tmpdir(), "cold-lint-"));
  const snapshots = await mkdtemp(path.join(tmpdir(), "kept-snapshots-"));
  const env = { ...process.env, OXLINT_TAILWINDCSS_CACHE_DIR: empty };
  const files = ["apps/playground/src/App.tsx"];
  let scratch: string | undefined;
  try {
    await withFileLintCache(
      ["scripts/verify.ts"],
      env,
      (actual) => expect(actual).toBe(env),
      snapshots,
    );
    expect(await readdir(snapshots)).toEqual([]);
    const failure = new TypeError("lint failed");
    const result = await rejectionOf(
      withFileLintCache(
        files,
        env,
        async (actual) => {
          scratch = actual["OXLINT_TAILWINDCSS_CACHE_DIR"];
          if (!scratch) {
            throw new TypeError("No scratch cache");
          }
          expect(actual["OXLINT_TAILWINDCSS_CACHE_READ_ONLY"]).toBe("1");
          expect(
            (await readdir(scratch)).filter((name) =>
              /^[a-f0-9]{32}\.json$/u.test(name),
            ),
          ).toHaveLength(1);
          await withFileLintCache(files, actual, (warm) =>
            expect(warm).toBe(actual),
          );
          throw failure;
        },
        snapshots,
      ),
    );
    expect(result).toBe(failure);
    expect(await readdir(empty)).toEqual([]);
    if (!scratch) {
      throw new TypeError("Lint did not run");
    }
    expect(existsSync(scratch)).toBe(false);
  } finally {
    await rm(empty, { recursive: true, force: true });
    await rm(snapshots, { recursive: true, force: true });
  }
});

const playgroundSnapshot = () => {
  const entry = tailwindEntryPoints.find(
    ({ root }) => root === "apps/playground",
  );
  if (entry === undefined) {
    throw new TypeError("The playground has no Tailwind entry point");
  }
  return path.basename(
    cacheArtifactPaths(path.resolve(repositoryRoot, entry.stylesheet)).json,
  );
};

/** The compiled design system a cold lint of the playground hands to the linter. */
const coldLintSnapshot = async (snapshots: string) => {
  const empty = await mkdtemp(path.join(tmpdir(), "cold-lint-"));
  try {
    return await withFileLintCache(
      ["apps/playground/src/App.tsx"],
      { ...process.env, OXLINT_TAILWINDCSS_CACHE_DIR: empty },
      async (actual) =>
        await readFile(
          path.join(
            actual["OXLINT_TAILWINDCSS_CACHE_DIR"] ?? empty,
            playgroundSnapshot(),
          ),
          "utf-8",
        ),
      snapshots,
    );
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
};

test("a cold file lint reuses the design system an earlier one compiled", async () => {
  const snapshots = await mkdtemp(path.join(tmpdir(), "kept-snapshots-"));
  const kept = path.join(snapshots, playgroundSnapshot());
  try {
    const compiled = await coldLintSnapshot(snapshots);
    expect(await readFile(kept, "utf-8")).toBe(compiled);
    // A compile would not reproduce the marker, so seeing it proves the reuse.
    const marked = JSON.stringify({ ...JSON.parse(compiled), marker: true });
    await writeFile(kept, marked);
    expect(await coldLintSnapshot(snapshots)).toBe(marked);
  } finally {
    await rm(snapshots, { recursive: true, force: true });
  }
});

test("a damaged kept design system is compiled again and the oldest ones are dropped", async () => {
  const snapshots = await mkdtemp(path.join(tmpdir(), "kept-snapshots-"));
  const kept = path.join(snapshots, playgroundSnapshot());
  const older = Array.from(
    { length: keptSnapshots },
    (_, index) => `${index.toString(16).padStart(32, "0")}.json`,
  );
  try {
    await writeFile(kept, '{"validClasses":[');
    for (const [index, name] of older.entries()) {
      const file = path.join(snapshots, name);
      await writeFile(file, "{}");
      await utimes(file, 1000 + index, 1000 + index);
    }
    const compiled = await coldLintSnapshot(snapshots);
    expect(JSON.parse(compiled)).toHaveProperty("componentClasses");
    expect(await readFile(kept, "utf-8")).toBe(compiled);
    expect((await readdir(snapshots)).toSorted()).toEqual(
      [...older.slice(1), playgroundSnapshot()].toSorted(),
    );
  } finally {
    await rm(snapshots, { recursive: true, force: true });
  }
});

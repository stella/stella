import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PUBLISHER_FIELD_COVERAGE_EVENT } from "@stll/case-law-ingestion-core/publisher-field-coverage";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  compareCheckouts,
  compareParserOutputs,
  firstDifference,
  formatParserOutputReport,
  ISOLATED_RUNTIME,
  runIsolated,
  runWithConcurrency,
} from "./parser-output-diff";
import { comparableRecord } from "./parser-output-record-fixtures";

const git = async (cwd: string, args: string[]) => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited, stderr).toBe(0);
};

test.each([
  ["SQL", "Database"],
  ["S3Client", "Object storage"],
  ["RedisClient", "Redis"],
])(
  "the isolated runtime refuses %s construction during module load",
  async (client, resource) => {
    const tree = path.resolve(import.meta.dir, "..");
    const directory = await mkdtemp(
      path.join(tmpdir(), "parser-output-client-"),
    );
    try {
      const worker = path.join(directory, "worker.ts");
      const imported = path.join(directory, "imported.ts");
      await Bun.write(
        worker,
        `${ISOLATED_RUNTIME}\nawait import("./imported.ts");\n`,
      );
      const run = {
        tree,
        worker,
        args: [tree, "-", String(Date.UTC(2100, 0, 1))],
      };
      for (const source of [
        `import { ${client} } from "bun"; export const client = new ${client}();`,
        `export const client = new Bun.${client}();`,
      ]) {
        await Bun.write(imported, source);
        expect(await rejectionOf(runIsolated(run))).toMatchObject({
          message: expect.stringContaining(
            `${resource} forbidden in parser-output-diff`,
          ),
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("parser workers respect their concurrency bound and preserve result order", async () => {
  let active = 0;
  let peak = 0;
  const releases: (() => void)[] = [];
  // Settles once `count` tasks are parked on their release.
  let parkedWaiter: { count: number; resolve: () => void } | undefined;
  const parked = async (count: number) => {
    if (releases.length >= count) {
      return;
    }
    const { promise, resolve } = Promise.withResolvers<undefined>();
    parkedWaiter = { count, resolve: () => resolve(undefined) };
    await promise;
  };
  const tasks = [0, 1, 2, 3].map((value) => async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => {
      releases.push(resolve);
      if (parkedWaiter !== undefined && releases.length >= parkedWaiter.count) {
        parkedWaiter.resolve();
        parkedWaiter = undefined;
      }
    });
    active -= 1;
    return value;
  });
  const results = runWithConcurrency(tasks, 2);
  await parked(2);
  expect(active).toBe(2);
  releases.shift()?.();
  await parked(2);
  releases.shift()?.();
  await parked(2);
  for (const release of releases.splice(0)) {
    release();
  }
  expect(await results).toEqual([0, 1, 2, 3]);
  expect(peak).toBe(2);
});

// A marker proof loads these modules at the base and at the head; only a PR
// that claims a marker runs it, so a module that opens a client at load
// would otherwise first fail an unrelated later proof.
test("the fixture harness loads every module it reads in the isolated runtime", async () => {
  const repository = path.resolve(import.meta.dir, "..");
  const directory = await mkdtemp(path.join(tmpdir(), "parser-output-load-"));
  try {
    const worker = path.join(directory, "worker.ts");
    const harness = path.join(repository, "scripts/parser-output-fixtures.ts");
    await Bun.write(
      worker,
      `${ISOLATED_RUNTIME}
const { loadFixtureModules } = await import(${JSON.stringify(harness)});
await loadFixtureModules();
`,
    );
    // A refused load exits non-zero, which rejects with the refusal; what a
    // module prints is not part of the check.
    await runIsolated({
      tree: repository,
      worker,
      args: [repository, "-", String(Date.UTC(2100, 0, 1))],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("isolated base and working tree parse the same fixture bytes and report the exact changed field", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "parser-diff-test-"));
  try {
    await git(root, ["init", "--quiet"]);
    await Bun.write(path.join(root, "tsconfig.scripts.json"), "{}");
    await Bun.write(path.join(root, "fixture.txt"), "original fixture");
    await Bun.write(
      path.join(root, "parser.ts"),
      "export const parse = (text: string) => ({ normalized: { text: text.trim() }, warnings: [] });",
    );
    await Bun.write(
      path.join(root, "runner.ts"),
      `
import { parse } from "../parser";
export const collectParserOutputs = async (root: string) => ({
  synthetic: { "fixture.txt": parse(await Bun.file(root + "/fixture.txt").text()) },
});`,
    );
    await git(root, [
      "add",
      "--",
      "tsconfig.scripts.json",
      "fixture.txt",
      "parser.ts",
      "runner.ts",
    ]);
    await git(root, [
      "-c",
      "user.name=Parser test",
      "-c",
      "user.email=parser@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "test: seed synthetic parser",
    ]);
    // Change the head fixture to prove the base receives the head bytes, too.
    await Bun.write(path.join(root, "fixture.txt"), "shared fixture");
    await Bun.write(
      path.join(root, "parser.ts"),
      "/* no-op source change */ export const parse = (text: string) => ({ normalized: { text: text.trim() }, warnings: [] });",
    );
    expect(
      await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
    ).toEqual([{ adapter: "synthetic", status: "identical" }]);
    const runnerPath = path.join(root, "runner.ts");
    const originalRunner = await Bun.file(runnerPath).text();
    const changedHarness =
      'throw new Error("Harness changed during comparison");';
    await Bun.write(
      runnerPath,
      `
import { parse } from "../parser";
export const collectParserOutputs = async (root: string) => {
  await Bun.write(${JSON.stringify(runnerPath)}, ${JSON.stringify(changedHarness)});
  return { synthetic: { "fixture.txt": parse(await Bun.file(root + "/fixture.txt").text()) } };
};`,
    );
    expect(
      await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
    ).toEqual([{ adapter: "synthetic", status: "identical" }]);
    expect(await Bun.file(runnerPath).text()).toBe(changedHarness);
    await Bun.write(runnerPath, originalRunner);
    await Bun.write(
      path.join(root, "parser.ts"),
      "export const parse = (text: string) => ({ normalized: { text: text.trim().toUpperCase() }, warnings: [] });",
    );
    expect(
      await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
    ).toEqual([
      {
        adapter: "synthetic",
        status: "different",
        fixture: "fixture.txt",
        field: "$.normalized.text",
        base: "shared fixture",
        head: "SHARED FIXTURE",
      },
    ]);
    // A selection compares only the named adapters; a name without fixture
    // output is uncovered rather than identical.
    expect(
      await compareCheckouts({
        root,
        base: "HEAD",
        runner: "runner.ts",
        adapters: ["absent"],
      }),
    ).toEqual([{ adapter: "absent", status: "uncovered" }]);
    // Base and head read one fixed instant, so the clock never shows as a
    // change; head also runs at a second instant, which exposes the read.
    await Bun.write(
      path.join(root, "parser.ts"),
      "export const parse = () => ({ text: Date.now(), date: new Date().toISOString() });",
    );
    expect(
      await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
    ).toEqual([
      {
        adapter: "synthetic",
        status: "clock-dependent",
        fixture: "fixture.txt",
        field: "$.date",
        base: "2100-01-01T00:00:00.000Z",
        head: "2101-07-16T13:37:42.123Z",
      },
    ]);
    await Bun.write(
      path.join(root, "parser.ts"),
      'export const parse = () => fetch("https://example.invalid");',
    );
    expect(
      await rejectionOf(
        compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
      ),
    ).toMatchObject({ message: expect.stringContaining("Network forbidden") });
    const list = Bun.spawn(["git", "worktree", "list", "--porcelain"], {
      cwd: root,
      stdout: "pipe",
    });
    expect(
      (await new Response(list.stdout).text()).match(/^worktree /gmu),
    ).toHaveLength(1);
    expect(await list.exited).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compares all fields, missing keys, ordered arrays and warnings deterministically", () => {
  expect(
    firstDifference({
      base: { z: 1, a: ["judge"] },
      head: { a: ["judge"], z: 1 },
    }),
  ).toBeUndefined();
  expect(
    firstDifference({
      base: { warnings: [] },
      head: { warnings: ["missing date"] },
    }),
  ).toEqual({ field: "$.warnings.length", base: 0, head: 1 });
  expect(
    firstDifference({
      base: { judgeKeys: ["one", "two"] },
      head: { judgeKeys: ["one", "three"] },
    }),
  ).toEqual({ field: "$.judgeKeys[1]", base: "two", head: "three" });
  expect(firstDifference({ base: {}, head: { slug: undefined } })?.field).toBe(
    "$.slug",
  );
  expect(
    firstDifference({ base: { "a.b": 1 }, head: { "a.b": 2 } })?.field,
  ).toBe('$["a.b"]');
  expect(() =>
    compareParserOutputs({ base: { adapter: {} }, head: { adapter: {} } }),
  ).toThrow("Missing fixture coverage");
});

test("JSONL reports distinguish exceptional scalar values without dropping fields", () => {
  expect(
    JSON.parse(
      formatParserOutputReport({
        values: [
          undefined,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          -0,
          1n,
          null,
          0,
        ],
        slug: undefined,
      }),
    ),
  ).toEqual({
    values: [
      { type: "undefined" },
      { type: "number", value: "NaN" },
      { type: "number", value: "Infinity" },
      { type: "number", value: "-Infinity" },
      { type: "number", value: "-0" },
      { type: "bigint", value: "1" },
      null,
      0,
    ],
    slug: { type: "undefined" },
  });
});

test.each([
  {
    name: "undefined object properties",
    before: "{}",
    after: "{ slug: undefined }",
    field: "$.slug",
    base: undefined,
    head: undefined,
  },
  {
    name: "undefined array entries",
    before: "{ value: [undefined] }",
    after: "{ value: [null] }",
    field: "$.value[0]",
    base: undefined,
    head: null,
  },
  {
    name: "NaN",
    before: "{ value: NaN }",
    after: "{ value: null }",
    field: "$.value",
    base: Number.NaN,
    head: null,
  },
  {
    name: "positive infinity",
    before: "{ value: Infinity }",
    after: "{ value: null }",
    field: "$.value",
    base: Number.POSITIVE_INFINITY,
    head: null,
  },
  {
    name: "negative infinity",
    before: "{ value: -Infinity }",
    after: "{ value: null }",
    field: "$.value",
    base: Number.NEGATIVE_INFINITY,
    head: null,
  },
  {
    name: "negative zero",
    before: "{ value: -0 }",
    after: "{ value: 0 }",
    field: "$.value",
    base: -0,
    head: 0,
  },
  {
    name: "bigint",
    before: "{ value: 1n }",
    after: "{ value: 2n }",
    field: "$.value",
    base: 1n,
    head: 2n,
  },
])(
  "worker transport preserves $name",
  async ({ before, after, field, base, head }) => {
    const root = await mkdtemp(path.join(tmpdir(), "parser-transport-test-"));
    try {
      await git(root, ["init", "--quiet"]);
      await Bun.write(path.join(root, "tsconfig.scripts.json"), "{}");
      await Bun.write(
        path.join(root, "parser.ts"),
        `export const value = ${before};`,
      );
      await Bun.write(
        path.join(root, "runner.ts"),
        'import { value } from "../parser"; export const collectParserOutputs = async () => ({ synthetic: { fixture: value } });',
      );
      await git(root, [
        "add",
        "--",
        "tsconfig.scripts.json",
        "parser.ts",
        "runner.ts",
      ]);
      await git(root, [
        "-c",
        "user.name=Parser test",
        "-c",
        "user.email=parser@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "-m",
        "test: seed transport fixture",
      ]);
      await Bun.write(
        path.join(root, "parser.ts"),
        `export const value = ${after};`,
      );
      expect(
        await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
      ).toEqual([
        {
          adapter: "synthetic",
          status: "different",
          fixture: "fixture",
          field,
          base,
          head,
        },
      ]);
      await Bun.write(
        path.join(root, "parser.ts"),
        `/* no-op */ export const value = ${before};`,
      );
      expect(
        await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
      ).toEqual([{ adapter: "synthetic", status: "identical" }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("workspace imports bind to each checkout rather than the installed head symlink", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "parser-workspace-test-"));
  try {
    await git(root, ["init", "--quiet"]);
    await Bun.write(path.join(root, "package.json"), '{"name":"fixture-root"}');
    await Bun.write(
      path.join(root, "packages/example/package.json"),
      '{"name":"@stll/example","exports":"./index.ts"}',
    );
    await Bun.write(
      path.join(root, "packages/example/index.ts"),
      'export const value = "base";',
    );
    await Bun.write(path.join(root, "tsconfig.scripts.json"), "{}");
    await Bun.write(
      path.join(root, "runner.ts"),
      'import { value } from "@stll/example"; export const collectParserOutputs = async () => ({ synthetic: { fixture: { value } } });',
    );
    await mkdir(path.join(root, "node_modules/@stll"), { recursive: true });
    await symlink(
      path.join(root, "packages/example"),
      path.join(root, "node_modules/@stll/example"),
    );
    await git(root, [
      "add",
      "--",
      "package.json",
      "packages/example/package.json",
      "packages/example/index.ts",
      "tsconfig.scripts.json",
      "runner.ts",
    ]);
    await git(root, [
      "-c",
      "user.name=Parser test",
      "-c",
      "user.email=parser@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "test: seed workspace",
    ]);
    await Bun.write(
      path.join(root, "packages/example/index.ts"),
      'export const value = "head";',
    );
    expect(
      await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
    ).toEqual([
      {
        adapter: "synthetic",
        status: "different",
        fixture: "fixture",
        field: "$.value",
        base: "base",
        head: "head",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("different lockfiles expose dependency-only changes in parser output", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "parser-dependencies-"));
  const install = async (version: string) => {
    await Bun.write(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "fixture-root",
        dependencies: { "fixture-reader": `file:./${version}` },
        scripts: { postinstall: "exit 1" },
      }),
    );
    const result = Bun.spawnSync(
      [process.execPath, "install", "--ignore-scripts"],
      {
        cwd: root,
        stderr: "pipe",
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  try {
    await git(root, ["init", "--quiet"]);
    await Bun.write(path.join(root, ".gitignore"), "node_modules/\n");
    await Bun.write(path.join(root, "tsconfig.scripts.json"), "{}");
    await Bun.write(
      path.join(root, "runner.ts"),
      'import { value } from "fixture-reader"; export const collectParserOutputs = async () => ({ synthetic: { fixture: { value } } });',
    );
    await mkdir(path.join(root, "apps"));
    await mkdir(path.join(root, "packages"));
    for (const version of ["1.0.0", "2.0.0"]) {
      await Bun.write(
        path.join(root, version, "package.json"),
        JSON.stringify({
          name: "fixture-reader",
          version,
          exports: "./index.ts",
        }),
      );
      await Bun.write(
        path.join(root, version, "index.ts"),
        `export const value = "${version}";`,
      );
    }
    await install("1.0.0");
    await git(root, ["add", "."]);
    await git(root, [
      "-c",
      "user.name=Parser test",
      "-c",
      "user.email=parser@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-m",
      "test: seed parser dependency",
    ]);
    await install("2.0.0");
    await mkdir(path.join(root, "node_modules/@stll"), { recursive: true });
    expect(
      await compareCheckouts({ root, base: "HEAD", runner: "runner.ts" }),
    ).toEqual([
      {
        adapter: "synthetic",
        status: "different",
        fixture: "fixture",
        field: "$.value",
        base: "1.0.0",
        head: "2.0.0",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(Object.values(PUBLISHER_FIELD_COVERAGE_EVENT))(
  "%s compares its counts and not the names it spells out",
  (message) => {
    const record = (attributes: Record<string, string | number>) =>
      comparableRecord({ severityText: "ERROR", message, attributes });
    const base = record({ adapterKey: "cz-ns", unmappedFieldCount: 1 });
    expect(
      firstDifference({
        base,
        head: record({
          adapterKey: "cz-ns",
          unmappedFieldCount: 1,
          sourceDocumentId: "fixture",
          unmappedFields: "field",
        }),
      }),
    ).toBeUndefined();
    expect(
      firstDifference({
        base,
        head: record({ adapterKey: "cz-ns", unmappedFieldCount: 2 }),
      })?.field,
    ).toBe("$.attributes.unmappedFieldCount");
  },
);

test("another warning is compared with the record it names", () => {
  const record = (sourceDocumentId: string) =>
    comparableRecord({
      severityText: "WARN",
      message: "case_law.fixture",
      attributes: { sourceDocumentId },
    });
  expect(
    firstDifference({ base: record("one"), head: record("two") })?.field,
  ).toBe("$.attributes.sourceDocumentId");
});

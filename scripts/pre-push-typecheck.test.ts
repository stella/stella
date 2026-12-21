import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  runSelectedPackages,
  runWithin,
  selectTouchedPackages,
  TYPECHECK_BUDGET_EXCLUSIONS,
  typecheckOutcome,
  validateTypecheckBudgetExclusions,
  workspacePackageNames,
} from "./pre-push-typecheck";

const manifests: Record<
  string,
  { name: string; scripts: { typecheck?: string } }
> = {
  "apps/web": { name: "@stll/web", scripts: { typecheck: "bun check" } },
  "packages/small": {
    name: "@stll/small",
    scripts: { typecheck: "bun check" },
  },
  "packages/renamed": {
    name: "@stll/renamed",
    scripts: { typecheck: "bun check" },
  },
  "packages/untyped": { name: "@stll/untyped", scripts: {} },
};

const select = (files: string[], deleted: readonly string[] = []) =>
  selectTouchedPackages(
    files,
    (directory) => manifests[directory] !== undefined,
    (directory) => {
      const manifest = manifests[directory];
      if (manifest === undefined) {
        throw new TypeError(`Unexpected ${directory}`);
      }
      return manifest;
    },
    (file) => !deleted.includes(file),
  );

const commandPath = path.join(import.meta.dirname, "pre-push-typecheck.ts");

const git = (repository: string, ...arguments_: string[]) => {
  const result = Bun.spawnSync(["git", ...arguments_], {
    cwd: repository,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Pre-push test",
      GIT_AUTHOR_EMAIL: "pre-push@example.com",
      GIT_COMMITTER_NAME: "Pre-push test",
      GIT_COMMITTER_EMAIL: "pre-push@example.com",
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
};

const createRepository = (packages: Record<string, { source?: string }>) => {
  const repository = mkdtempSync(path.join(os.tmpdir(), "pre-push-typecheck-"));
  for (const app of ["api", "web"]) {
    mkdirSync(path.join(repository, "apps", app), { recursive: true });
    writeFileSync(
      path.join(repository, "apps", app, "package.json"),
      JSON.stringify({ name: `@stll/${app}` }),
    );
  }
  for (const [name, { source = "export {};\n" }] of Object.entries(packages)) {
    const directory = path.join(repository, "packages", name);
    mkdirSync(path.join(directory, "src"), { recursive: true });
    writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        name: `@test/${name}`,
        scripts: { typecheck: "bun check" },
      }),
    );
    writeFileSync(
      path.join(directory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { noEmit: true, strict: true, types: [] },
        include: ["src"],
      }),
    );
    writeFileSync(path.join(directory, "src", "index.ts"), source);
  }
  git(repository, "init", "--quiet");
  git(repository, "add", ".");
  git(repository, "commit", "--quiet", "-m", "initial");
  return repository;
};

const runCommand = (repository: string, base = "HEAD~1") =>
  Bun.spawnSync(
    ["bun", commandPath, "--base", base, "--repo-root", repository],
    {
      cwd: repository,
      stdout: "pipe",
      stderr: "pipe",
    },
  );

test("each changed TypeScript file maps only to its owning package", () => {
  expect(
    select([
      "packages/small/src/a.ts",
      "packages/small/src/b.tsx",
      "apps/web/src/route.ts",
    ]).map(({ name }) => name),
  ).toEqual(["@stll/web", "@stll/small"]);
});

test("root-only and non-TypeScript changes select no packages", () => {
  expect(
    select(["scripts/tool.ts", "package.json", "apps/web/style.css"]),
  ).toEqual([]);
});

test("a deleted TypeScript path still selects its package", () => {
  expect(
    select(
      ["packages/small/src/deleted.ts"],
      ["packages/small/src/deleted.ts"],
    ).map(({ files, name }) => ({ files, name })),
  ).toEqual([{ files: [], name: "@stll/small" }]);
});

test("a package receives only its own changed files, relative to its directory", () => {
  expect(
    select([
      "packages/small/src/b.tsx",
      "packages/small/src/a.ts",
      "packages/small/src/a.test.ts",
      "packages/small/src/a.playwright.spec.ts",
      "packages/small/src/types.d.ts",
      "apps/web/src/route.ts",
    ]).map(({ files }) => files),
  ).toEqual([["src/route.ts"], ["src/a.ts", "src/b.tsx"]]);
});

test("a deleted package is ignored without reading its removed manifest", () => {
  const reads: string[] = [];
  expect(
    selectTouchedPackages(
      ["packages/removed/src/index.ts"],
      () => false,
      (directory) => {
        reads.push(directory);
        throw new TypeError(`Unexpected manifest read for ${directory}`);
      },
      () => false,
    ),
  ).toEqual([]);
  expect(reads).toEqual([]);
});

test("a renamed package is selected at its new location", () => {
  expect(
    select(
      ["packages/removed/src/index.ts", "packages/renamed/src/index.ts"],
      ["packages/removed/src/index.ts"],
    ),
  ).toEqual([
    {
      directory: "packages/renamed",
      files: ["src/index.ts"],
      name: "@stll/renamed",
      typecheck: "bun check",
    },
  ]);
});

test("a package without a typecheck script is skipped and named", async () => {
  const packages = select(["packages/untyped/src/index.ts"]);
  expect(packages).toEqual([
    {
      directory: "packages/untyped",
      files: ["src/index.ts"],
      name: "@stll/untyped",
      typecheck: undefined,
    },
  ]);
  const runs: string[] = [];
  const reports: string[] = [];
  expect(
    await runSelectedPackages(
      packages,
      async ({ name }) => {
        runs.push(name);
        return { status: "completed", exitCode: 0 };
      },
      (message) => {
        reports.push(message);
      },
    ),
  ).toBe(0);
  expect(runs).toEqual([]);
  expect(reports).toEqual([
    "pre-push typecheck: skipping @stll/untyped (no typecheck script)",
  ]);
});

test("an over-budget package is skipped while an unlisted package runs", async () => {
  const packages = select([
    "apps/web/src/route.ts",
    "packages/small/src/index.ts",
  ]);
  const runs: string[] = [];
  const reports: string[] = [];

  expect(
    await runSelectedPackages(
      packages,
      async ({ name }) => {
        runs.push(name);
        return { status: "completed", exitCode: 0 };
      },
      (message) => {
        reports.push(message);
      },
    ),
  ).toBe(0);
  expect(runs).toEqual(["@stll/small"]);
  expect(reports).toEqual([
    "pre-push-typecheck: @stll/web skipped (75.6 s, 1.14 GB measured; over the pre-push budget); run typecheck:changed locally or let CI check it",
    "pre-push typecheck: checking @stll/small",
  ]);
});

test("a package over the shared budget leaves the rest to CI without failing", async () => {
  const runs: string[] = [];
  const reports: string[] = [];
  expect(
    await runSelectedPackages(
      select(["packages/renamed/src/a.ts", "packages/small/src/a.ts"]),
      async ({ name }) => {
        runs.push(name);
        return { status: "over-budget" };
      },
      (message) => {
        reports.push(message);
      },
    ),
  ).toBe(0);
  expect(runs).toEqual(["@stll/renamed"]);
  expect(reports.at(-1)).toBe(
    "pre-push typecheck: @stll/renamed did not finish within the pre-push budget; CI checks the remaining packages",
  );
});

test("a deadline stops a running check and never starts a late one", async () => {
  expect(
    await runWithin({
      command: [process.execPath, "-e", "await Bun.sleep(30_000)"],
      cwd: os.tmpdir(),
      remainingMs: 100,
    }),
  ).toEqual({ status: "over-budget" });
  // Spawning a missing executable throws, so this also shows nothing started.
  expect(
    await runWithin({
      command: ["stella-missing-executable"],
      cwd: os.tmpdir(),
      remainingMs: 0,
    }),
  ).toEqual({ status: "over-budget" });
});

test("only a check that was stopped counts as over budget", () => {
  const stopped = [
    { exitCode: null, signalCode: "SIGTERM" },
    { exitCode: null, signalCode: "SIGKILL" },
    { exitCode: 143, signalCode: null },
    { exitCode: 137, signalCode: null },
  ];
  for (const child of stopped) {
    expect(typecheckOutcome(child, true)).toEqual({ status: "over-budget" });
    expect(typecheckOutcome(child, false).status).toBe("completed");
  }
  expect(typecheckOutcome({ exitCode: 2, signalCode: null }, true)).toEqual({
    status: "completed",
    exitCode: 2,
  });
  expect(
    typecheckOutcome({ exitCode: null, signalCode: "SIGINT" }, true),
  ).toEqual({ status: "completed", exitCode: 1 });
});

test("a check that ends in time reports its own exit code", async () => {
  expect(
    await runWithin({
      command: [process.execPath, "-e", "process.exit(7)"],
      cwd: os.tmpdir(),
      remainingMs: 30_000,
    }),
  ).toEqual({ status: "completed", exitCode: 7 });
});

test("a stale budget exclusion is rejected", () => {
  expect(() =>
    validateTypecheckBudgetExclusions(
      [
        ...TYPECHECK_BUDGET_EXCLUSIONS,
        {
          name: "@stll/unknown",
          measuredTime: "21 s",
          measuredMemory: "401 MB",
        },
      ],
      new Set(["@stll/api", "@stll/web", "@stll/small"]),
    ),
  ).toThrow("budget exclusion names unknown package @stll/unknown");
});

test("every real budget exclusion names a real workspace package", () => {
  expect(() =>
    validateTypecheckBudgetExclusions(
      TYPECHECK_BUDGET_EXCLUSIONS,
      workspacePackageNames(path.resolve(import.meta.dirname, "..")),
    ),
  ).not.toThrow();
});

test("the command defaults to the repository root when the option is absent", () => {
  const repository = createRepository({
    small: {},
  });
  try {
    writeFileSync(
      path.join(repository, "packages", "small", "src", "index.ts"),
      "export const changed = true;\n",
    );
    git(repository, "commit", "--quiet", "--all", "-m", "change source");

    const script = path.join(repository, "scripts", path.basename(commandPath));
    mkdirSync(path.dirname(script));
    for (const file of [path.basename(commandPath), "typecheck-changed.ts"]) {
      copyFileSync(
        path.join(import.meta.dirname, file),
        path.join(repository, "scripts", file),
      );
    }
    for (const dependency of ["node_modules", "packages/scripts"]) {
      symlinkSync(
        path.resolve(import.meta.dirname, "..", dependency),
        path.join(repository, dependency),
        "dir",
      );
    }
    const result = Bun.spawnSync(["bun", script, "--base", "HEAD^"], {
      cwd: os.tmpdir(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("checking @test/small");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("the command ignores a deleted package whose directory remains", () => {
  const repository = createRepository({ removed: {} });
  try {
    rmSync(path.join(repository, "packages", "removed"), { recursive: true });
    mkdirSync(path.join(repository, "packages", "removed", "node_modules"), {
      recursive: true,
    });
    git(repository, "add", "--all");
    git(repository, "commit", "--quiet", "-m", "remove package");

    const result = runCommand(repository);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toBe("");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("the command checks a moved TypeScript file only where it now lives", () => {
  const repository = createRepository({
    source: {
      source: "export const sourceOnly = true;\n",
    },
    destination: {},
  });
  try {
    git(
      repository,
      "mv",
      "packages/source/src/index.ts",
      "packages/destination/src/moved.ts",
    );
    git(repository, "add", "--all");
    git(repository, "commit", "--quiet", "-m", "move source");

    const result = runCommand(repository);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain(
      "skipping @test/source (no changed source files)",
    );
    expect(result.stdout.toString()).toContain("checking @test/destination");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("a package selection error reports the failure and leaves checking to CI", () => {
  const result = Bun.spawnSync(["bun", commandPath, "--base", "missing-ref"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toMatch(
    /^pre-push-typecheck: package selection failed \(.+\); CI checks the packages\n$/u,
  );
  expect(result.stderr.toString()).toBe("");
});

test("a stale budget exclusion reports its distinct fail-open message", () => {
  const repository = mkdtempSync(path.join(os.tmpdir(), "pre-push-typecheck-"));
  try {
    mkdirSync(path.join(repository, "apps"));
    mkdirSync(path.join(repository, "packages"));

    const result = runCommand(repository, "HEAD");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(
      "pre-push-typecheck: budget exclusion list is stale (budget exclusion names unknown package @stll/web); CI checks the packages\n",
    );
    expect(result.stderr.toString()).toBe("");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("a typecheck that runs and fails blocks the command", () => {
  const repository = createRepository({ failing: {} });
  try {
    writeFileSync(
      path.join(repository, "packages", "failing", "src", "index.ts"),
      "export const changed: string = 1;\n",
    );
    git(repository, "add", "--all");
    git(repository, "commit", "--quiet", "-m", "change package");

    const result = runCommand(repository);
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("TS2322");
    expect(result.stdout.toString()).toContain("checking @test/failing");
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

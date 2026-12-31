import { beforeAll, expect, spyOn, test } from "bun:test";
import { readFileSync, watch } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  cacheArtifactPaths,
  writeDeclarationAnswers,
  writeDesignSystemSnapshot,
} from "oxlint-tailwindcss";
import * as v from "valibot";

import { repoRelativePath } from "@stll/portable-path";

import { nestedScope } from "../lint/scopes.ts";
import tailwindConfig from "../lint/tailwind/oxlint.config.ts";
import oxlintConfig from "../oxlint.config.ts";
import {
  CI_GENERATED_DIRECTORIES,
  TAILWIND_CLASS_CACHE,
} from "../packages/scripts/src/generated-files";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import {
  checkCache,
  mergeCache,
  parseCollectedClasses,
  snapshotProblems,
  tailwindEntryPoints,
  tailwindFailureMessages,
  writeCache,
} from "./generate-tailwind-classes";
import { GENERATORS } from "./generated-files";
import type { LintConfig } from "./lint-config.ts";
import { TAILWIND_LINT_CACHE_DIR } from "./tailwind-lint-cache";

const repositoryRoot = path.resolve(import.meta.dir, "..");
const pluginPath = path.join(repositoryRoot, "node_modules/oxlint-tailwindcss");
const generatedCache = path.join(repositoryRoot, ".tailwind-cache");

// timeout: Cold generation compiles every repository Tailwind design system.
beforeAll(async () => {
  const generated = Bun.spawn(
    ["bun", "scripts/generate-tailwind-classes.ts", "--write"],
    { cwd: repositoryRoot, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(generated.stdout).text(),
    new Response(generated.stderr).text(),
    generated.exited,
  ]);
  expect(exitCode, stdout + stderr).toBe(0);
}, 60_000);
const report = v.object({
  diagnostics: v.array(
    v.object({
      code: v.optional(v.string(), ""),
      message: v.string(),
      severity: v.string(),
    }),
  ),
});

test("snapshot names track workspace CSS and published package versions", async () => {
  const fixture = await mkdtemp(
    path.join(repositoryRoot, ".tailwind-workspace-cache-test-"),
  );
  try {
    const entry = path.join(fixture, "entry.css");
    const workspace = path.join(fixture, "packages", "theme");
    const workspaceLink = path.join(
      fixture,
      "node_modules",
      "@fixture",
      "theme",
    );
    const published = path.join(fixture, "node_modules", "published-theme");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await mkdir(path.dirname(workspaceLink), { recursive: true });
    await mkdir(published, { recursive: true });
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({
        name: "@fixture/theme",
        version: "1.0.0",
        exports: {
          "./styles.css": {
            style: "./src/styles.css",
            default: "./src/default.css",
          },
        },
      }),
    );
    await writeFile(
      path.join(workspace, "src", "styles.css"),
      "@theme { --color-workspace: red; }\n",
    );
    await writeFile(
      path.join(workspace, "src", "default.css"),
      "@theme { --color-default: red; }\n",
    );
    await symlink(workspace, workspaceLink, "dir");
    await writeFile(
      path.join(published, "package.json"),
      JSON.stringify({ name: "published-theme", version: "1.0.0" }),
    );
    await writeFile(
      path.join(published, "styles.css"),
      "@theme { --color-published: red; }\n",
    );
    await writeFile(
      entry,
      '@import "@fixture/theme/styles.css";\n@import "published-theme/styles.css";\n',
    );

    const snapshotName = () => path.basename(cacheArtifactPaths(entry).json);
    const original = snapshotName();
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({
        name: "@fixture/theme",
        version: "2.0.0",
        exports: {
          "./styles.css": {
            style: "./src/styles.css",
            default: "./src/default.css",
          },
        },
      }),
    );
    expect(snapshotName()).toBe(original);

    await writeFile(
      path.join(workspace, "src", "styles.css"),
      "@theme { --color-workspace: blue; }\n",
    );
    const afterWorkspaceCssChange = snapshotName();
    expect(afterWorkspaceCssChange).not.toBe(original);

    await writeFile(
      path.join(published, "package.json"),
      JSON.stringify({ name: "published-theme", version: "2.0.0" }),
    );
    expect(snapshotName()).not.toBe(afterWorkspaceCssChange);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

const workspaceThemeFixture = async (
  manifest: Readonly<Record<string, unknown>>,
  importSpecifier: string,
) => {
  const fixture = await mkdtemp(
    path.join(repositoryRoot, ".tailwind-workspace-cache-test-"),
  );
  const workspace = path.join(fixture, "packages", "theme");
  const workspaceLink = path.join(fixture, "node_modules", "@fixture", "theme");
  await mkdir(path.join(workspace, "src"), { recursive: true });
  await mkdir(path.dirname(workspaceLink), { recursive: true });
  await symlink(workspace, workspaceLink, "dir");
  const writeManifest = async (version: string) =>
    writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ name: "@fixture/theme", version, ...manifest }),
    );
  await writeManifest("1.0.0");
  const palette = path.join(workspace, "src", "palette.css");
  await writeFile(palette, "@theme { --color-palette: red; }\n");
  const entry = path.join(fixture, "entry.css");
  await writeFile(entry, `@import "${importSpecifier}";\n`);
  return {
    fixture,
    palette,
    writeManifest,
    snapshotName: () => path.basename(cacheArtifactPaths(entry).json),
  };
};

test("snapshot names track workspace CSS reached through a wildcard export", async () => {
  const theme = await workspaceThemeFixture(
    { exports: { "./styles/*": "./src/*.css" } },
    "@fixture/theme/styles/palette",
  );
  try {
    const original = theme.snapshotName();
    await theme.writeManifest("2.0.0");
    expect(theme.snapshotName()).toBe(original);
    await writeFile(theme.palette, "@theme { --color-palette: blue; }\n");
    expect(theme.snapshotName()).not.toBe(original);
  } finally {
    await rm(theme.fixture, { recursive: true, force: true });
  }
});

test("overlapping wildcard exports resolve to the most specific pattern", async () => {
  const theme = await workspaceThemeFixture(
    { exports: { "./*": "./generic/*", "./*.css": "./src/*.css" } },
    "@fixture/theme/palette.css",
  );
  try {
    await mkdir(path.join(theme.fixture, "packages", "theme", "generic"));
    await writeFile(
      path.join(theme.fixture, "packages", "theme", "generic", "palette.css"),
      "@theme { --color-generic: red; }\n",
    );
    const original = theme.snapshotName();
    await writeFile(theme.palette, "@theme { --color-palette: blue; }\n");
    expect(theme.snapshotName()).not.toBe(original);
  } finally {
    await rm(theme.fixture, { recursive: true, force: true });
  }
});

test("an unresolvable workspace CSS import keys on the package's stylesheets", async () => {
  const theme = await workspaceThemeFixture(
    { exports: { "./other.css": "./src/other.css" } },
    "@fixture/theme/palette.css",
  );
  try {
    const original = theme.snapshotName();
    await theme.writeManifest("2.0.0");
    expect(theme.snapshotName()).toBe(original);
    await writeFile(theme.palette, "@theme { --color-palette: blue; }\n");
    expect(theme.snapshotName()).not.toBe(original);
  } finally {
    await rm(theme.fixture, { recursive: true, force: true });
  }
});

const lintFixture = async ({
  cache,
  source,
  readOnly = true,
  collect,
}: {
  cache: string;
  source: string;
  readOnly?: boolean;
  collect?: string;
}) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "stella-tailwind-cache-test-"),
  );
  try {
    const input = path.join(directory, "input.tsx");
    await Bun.write(input, source);
    const config = path.join(directory, "oxlint.config.ts");
    await Bun.write(
      config,
      `export default ${JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: [pluginPath],
        settings: {
          tailwindcss: {
            entryPoint: path.join(
              repositoryRoot,
              "apps/web/src/styles/app.css",
            ),
          },
        },
        rules: {
          "tailwindcss/no-conflicting-classes": "error",
          "tailwindcss/no-deprecated-classes": "error",
          "tailwindcss/no-duplicate-classes": "error",
          "tailwindcss/no-unknown-classes": "error",
        },
      })};`,
    );
    const child = Bun.spawn(
      [
        "bun",
        "lint",
        "--no-script",
        "--flavor=oxlint",
        "-c",
        config,
        "--format",
        "json",
        input,
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          OXLINT_TAILWINDCSS_CACHE_DIR: cache,
          OXLINT_TAILWINDCSS_CACHE_READ_ONLY: readOnly ? "1" : "0",
          // Empty turns collection off, so a plain pass reports a missing
          // answer even when this process inherited a collect file.
          OXLINT_TAILWINDCSS_CACHE_COLLECT: collect ?? "",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { ...v.parse(report, JSON.parse(stdout)), stderr, exitCode };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

// timeout: Two file lints can compile their own design systems concurrently.
test("positional file lints agree with the full cache on valid and duplicate classes", async () => {
  // The scripts locate the repository by module path. Give them a private root
  // so concurrent directory lints cannot discover the deliberately invalid file.
  const root = await mkdtemp(path.join(tmpdir(), "lint-files-"));
  const empty = path.join(root, "empty");
  try {
    await mkdir(empty);
    const src = path.join(root, "apps/playground/src");
    await mkdir(src, { recursive: true });
    for (const file of [
      "scripts/lint.ts",
      "scripts/lint-command.ts",
      "scripts/generate-tailwind-classes.ts",
      "lint/scopes.ts",
      "lint/tailwind/oxlint.config.ts",
    ]) {
      await cp(path.join(repositoryRoot, file), path.join(root, file));
    }
    for (const entry of ["node_modules", "packages", "oxlint.config.ts"]) {
      await symlink(path.join(repositoryRoot, entry), path.join(root, entry));
    }
    const css = path.join(src, "styles.css");
    const complete = path.join(root, "complete");
    await mkdir(complete);
    await writeFile(css, '@import "tailwindcss";\n');
    await writeDesignSystemSnapshot(css, complete);
    await writeDeclarationAnswers(css, ["flex"], complete);
    const lint = async (input: string, cache: string) => {
      const child = Bun.spawn(
        [
          "bun",
          "scripts/lint.ts",
          "--config=tailwind",
          "--format=json",
          repoRelativePath(root, input),
        ],
        {
          cwd: root,
          env: { ...process.env, OXLINT_TAILWINDCSS_CACHE_DIR: cache },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stdout, stderr).not.toBe("");
      return { ...v.parse(report, JSON.parse(stdout)), exitCode };
    };
    const good = path.join(src, "good.tsx");
    const bad = path.join(src, "bad.tsx");
    await writeFile(
      good,
      'export const Good = () => <div className="flex" />;\n',
    );
    await writeFile(
      bad,
      'export const Bad = () => <div className="flex flex" />;\n',
    );
    const full = await Promise.all([lint(good, complete), lint(bad, complete)]);
    expect(full[0]).toEqual({ diagnostics: [], exitCode: 0 });
    expect(full[1].exitCode).toBe(1);
    expect(full[1].diagnostics.map((d) => d.code)).toEqual([
      "tailwindcss(no-duplicate-classes)",
    ]);
    expect(await Promise.all([lint(good, empty), lint(bad, empty)])).toEqual(
      full,
    );
    expect(await readdir(empty)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("read-only lint uses the complete generated cache for all Tailwind rules", async () => {
  const result = await lintFixture({
    cache: generatedCache,
    source:
      'export const A = () => <div className="flex flex block flex-shrink-0" />;\n',
  });
  expect(result.stderr).not.toContain("Worker");
  expect(
    result.diagnostics
      .map(({ code }) => code)
      .toSorted((a, b) => {
        if (a === b) {
          return 0;
        }
        return a < b ? -1 : 1;
      }),
  ).toEqual([
    "tailwindcss(no-conflicting-classes)",
    "tailwindcss(no-conflicting-classes)",
    "tailwindcss(no-deprecated-classes)",
    "tailwindcss(no-duplicate-classes)",
  ]);
});

test("concurrent declaration writers merge answers in the same shard", async () => {
  const cache = await mkdtemp(
    path.join(tmpdir(), "stella-tailwind-concurrent-cache-"),
  );
  try {
    await cp(generatedCache, cache, { recursive: true });
    const left = "cache-regression-9";
    const right = "cache-regression-22";
    const seeded = await lintFixture({
      cache,
      source: `const seed = <div className="${left}" />;`,
      readOnly: false,
    });
    expect(seeded.exitCode).toBe(1);
    let shardFile: string | undefined;
    for (const name of await readdir(cache)) {
      // The shard holding `left` is found by content, not by recomputing
      // the dependency's shard hash.
      if (!/\.decl-[0-9a-f]{2}\.json$/u.test(name)) {
        continue;
      }
      const candidate = path.join(cache, name);
      if ((await readFile(candidate, "utf-8")).includes(JSON.stringify(left))) {
        shardFile = candidate;
        break;
      }
    }
    if (shardFile === undefined) {
      throw new TypeError("Tailwind shard missing");
    }
    await rm(shardFile, { force: true });
    await writeFile(`${shardFile}.lock`, "");
    const writes = Promise.all([
      lintFixture({
        cache,
        source: `const a = <div className="${left}" />;`,
        readOnly: false,
      }),
      lintFixture({
        cache,
        source: `const b = <div className="${right}" />;`,
        readOnly: false,
      }),
    ]);
    await Bun.sleep(1500);
    await unlink(`${shardFile}.lock`);
    const results = await writes;
    expect(results.map(({ exitCode }) => exitCode)).toEqual([1, 1]);
    const persisted = JSON.parse(await readFile(shardFile, "utf-8"));
    expect(Object.keys(persisted)).toContain(left);
    expect(Object.keys(persisted)).toContain(right);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});

test("answers for classes named like object properties persist and reload", async () => {
  const cache = await mkdtemp(
    path.join(tmpdir(), "stella-tailwind-prototype-cache-"),
  );
  try {
    await cp(generatedCache, cache, { recursive: true });
    const source =
      'const a = <div className="constructor toString __proto__" />;';
    const generated = await lintFixture({ cache, source, readOnly: false });
    const reloaded = await lintFixture({ cache, source });
    for (const result of [generated, reloaded]) {
      expect(
        result.diagnostics.filter(
          ({ message }) =>
            message.includes("Error running JS plugin") ||
            message.includes("tailwind design system not loaded"),
        ),
      ).toEqual([]);
    }
    const answers = new Map<string, unknown>();
    for (const name of await readdir(cache)) {
      if (name.includes(".decl-")) {
        for (const [token, answer] of Object.entries(
          JSON.parse(await readFile(path.join(cache, name), "utf-8")),
        )) {
          answers.set(token, answer);
        }
      }
    }
    expect(answers.get("constructor")).toEqual({
      valid: false,
      declarations: [],
      values: {},
    });
    for (const token of ["toString", "__proto__"]) {
      expect({ token, answer: answers.get(token) }).toEqual({
        token,
        answer: { valid: false, declarations: [], values: {} },
      });
    }
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});

const snapshotA = `${"a".repeat(32)}.json`;
const shardA = `${"a".repeat(32)}.decl-00.json`;
const shard = (answers: Record<string, unknown>) =>
  `${JSON.stringify(answers)}\n`;

test("the cache check compares digests and never compiles", async () => {
  // Every compile starts a lint child process; the check starts none.
  const spawn = spyOn(Bun, "spawn");
  const spawnSync = spyOn(Bun, "spawnSync");
  try {
    expect(await checkCache()).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    spawnSync.mockRestore();
  }
});

test("the cache check names each stylesheet whose derived snapshot is missing", async () => {
  const generated = await readdir(generatedCache);
  const shards = new Set(generated.filter((name) => name.includes(".decl-")));
  const stylesheets = [
    ...new Set(tailwindEntryPoints.map(({ stylesheet }) => stylesheet)),
  ];
  expect(
    snapshotProblems(shards).map((problem) => problem.split(":")[0]),
  ).toEqual(stylesheets.map((stylesheet) => `- ${stylesheet}`).toSorted());
});

test("every Tailwind entry point is linted by the Tailwind rules", () => {
  // A mapping no rule reads names a snapshot lint never loads, so the
  // generator never writes it and the cache check would demand it.
  const linted = oxlintConfig.overrides.flatMap(({ files, rules }) =>
    Object.keys(rules ?? {}).some((rule) => rule.startsWith("tailwindcss/"))
      ? files
      : [],
  );
  for (const { root } of tailwindEntryPoints) {
    expect({
      root,
      linted: linted.some((glob) => glob.startsWith(`${root}/`)),
    }).toEqual({ root, linted: true });
  }
});

test("the cache write keeps unused answers and drops obsolete snapshots", () => {
  const obsolete = "b".repeat(32);
  const merged = mergeCache(
    new Map([
      [`${obsolete}.json`, '{"v":0}\n'],
      [`${obsolete}.decl-00.json`, shard({ "w-[1px]": { valid: true } })],
      [snapshotA, '{"v":0}\n'],
      [
        shardA,
        shard({ "w-[1px]": { valid: false }, "w-[9px]": { valid: true } }),
      ],
      [`${"a".repeat(32)}.decl-ff.json`, shard({ "h-[9px]": { valid: true } })],
    ]),
    new Map([
      [snapshotA, '{"v":1}\n'],
      [
        shardA,
        shard({ "w-[1px]": { valid: true }, "w-[2px]": { valid: true } }),
      ],
    ]),
  );
  expect(Object.fromEntries(merged)).toEqual({
    [shardA]: shard({
      "w-[1px]": { valid: true },
      "w-[2px]": { valid: true },
      "w-[9px]": { valid: true },
    }),
    [`${"a".repeat(32)}.decl-ff.json`]: shard({ "h-[9px]": { valid: true } }),
    [snapshotA]: '{"v":1}\n',
  });
});

const cacheArtifacts = async (directory: string) =>
  (await readdir(directory))
    .filter((name) => TAILWIND_CLASS_CACHE.file.test(name))
    .toSorted();

const webSnapshot = path.basename(
  cacheArtifactPaths(path.join(repositoryRoot, "apps/web/src/styles/app.css"))
    .json,
);

const expectCompleteCache = async (cache: string, expected: string[]) => {
  expect(await cacheArtifacts(cache)).toEqual(expected);
  for (const name of expected) {
    JSON.parse(await readFile(path.join(cache, name), "utf-8"));
  }
};

// timeout: cold Tailwind compilation may take longer than Bun's default.
test("regeneration never exposes a missing or partial snapshot", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "tailwind-publish-"));
  const cache = path.join(fixture, "cache");
  await cp(generatedCache, cache, { recursive: true });
  const snapshots = await cacheArtifacts(generatedCache);
  expect(snapshots).toContain(webSnapshot);
  const changedSnapshot = path.join(cache, webSnapshot);
  const original = await readFile(changedSnapshot, "utf-8");
  await writeFile(changedSnapshot, `${original}\n`);
  // Not an artifact, so publishing leaves it alone. It survives only if the
  // directory does: a replaced or recreated cache directory loses it.
  const directoryMarker = path.join(cache, "directory-marker");
  await writeFile(directoryMarker, "kept");
  const writer = writeCache(cache);
  let reads = 0;
  const readSnapshots = async () => {
    for (const name of snapshots) {
      JSON.parse(await readFile(path.join(cache, name), "utf-8"));
      reads += 1;
    }
    return "read" as const;
  };
  while (true) {
    const reading = readSnapshots();
    const result = await Promise.race([
      writer.then(() => "done" as const),
      reading,
    ]);
    if (result === "done") {
      await reading;
      break;
    }
  }
  await writer;
  await expectCompleteCache(cache, snapshots);
  expect(await readFile(changedSnapshot, "utf-8")).toBe(original);
  expect(await readFile(directoryMarker, "utf-8")).toBe("kept");
  expect(reads).toBeGreaterThan(0);
  await rm(fixture, { recursive: true, force: true });
}, 120_000);

// timeout: one cold Tailwind compilation (72 to 92 s on CI runners); the
// writer that waited behind it reuses its cache instead of compiling again.
test("concurrent generators wait for the writer lock and leave a complete cache", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "tailwind-publish-"));
  const cache = path.join(fixture, "cache");
  await cp(generatedCache, cache, { recursive: true });
  const expected = await cacheArtifacts(generatedCache);
  // Require publication even when the copied cache was already current.
  await unlink(path.join(cache, webSnapshot));
  const lock = `${cache}.lock`;
  const buildsBefore = new Set(
    await Array.fromAsync(
      new Bun.Glob(".tailwind-cache-build-*").scan({
        cwd: fixture,
        onlyFiles: false,
      }),
    ),
  );
  await writeFile(
    lock,
    JSON.stringify({
      createdAt: Date.now(),
      pid: process.pid,
      token: "test-owner",
    }),
  );
  const builds = new Set<string>();
  const watcher = watch(fixture, (_event, name) => {
    if (name?.startsWith(".tailwind-cache-build-") === true) {
      builds.add(name);
    }
  });
  const watchErrors: Error[] = [];
  watcher.on("error", (error) => {
    watchErrors.push(error);
  });
  const writers = [writeCache(cache), writeCache(cache)];
  try {
    // real-time: the lock must remain exclusive while another writer owns it.
    await Bun.sleep(2 * 1000);
    expect(builds.size).toBe(0);
    expect(
      await Array.fromAsync(
        new Bun.Glob(".tailwind-cache-build-*").scan({
          cwd: fixture,
          onlyFiles: false,
        }),
      ),
    ).toEqual([...buildsBefore]);
  } finally {
    await rm(lock, { force: true });
  }
  await Promise.all(writers);
  watcher.close();
  expect(watchErrors).toEqual([]);
  // The second writer asked before the first took the lock, so the first
  // writer's cache already reflects its sources: one compilation serves both.
  expect(builds.size).toBe(1);
  await expectCompleteCache(cache, expected);
  await rm(fixture, { recursive: true, force: true });
}, 120_000);

test("a crash inside the Tailwind plugin fails generation", () => {
  const crash =
    "Error running JS plugin.\nTypeError: boom\n    at ask (/repo/node_modules/oxlint-tailwindcss/dist/index.cjs:1:1)";
  expect(
    tailwindFailureMessages([
      crash,
      "Error running JS plugin.\nTypeError: other\n    at rule (/repo/.oxlint-plugins/other.ts:1:1)",
      "tailwind design system not loaded: Tailwind cache is incomplete",
      "Unused oxlint-disable directive",
      crash,
    ]),
  ).toEqual([
    crash,
    "tailwind design system not loaded: Tailwind cache is incomplete",
  ]);
});

test("oxlint.config.ts makes every lint read the generated cache", () => {
  const cacheEnv = (overrides: Record<string, string>) => {
    const child = Bun.spawnSync(
      [
        "bun",
        "-e",
        'await import("./oxlint.config.ts"); console.log(JSON.stringify([process.env.OXLINT_TAILWINDCSS_CACHE_DIR, process.env.OXLINT_TAILWINDCSS_CACHE_READ_ONLY]));',
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => !name.startsWith("OXLINT_TAILWINDCSS_CACHE_"),
            ),
          ),
          ...overrides,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return JSON.parse(child.stdout.toString());
  };
  expect(cacheEnv({})).toEqual([generatedCache, "1"]);
  expect(
    cacheEnv({
      OXLINT_TAILWINDCSS_CACHE_DIR: "/generation",
      OXLINT_TAILWINDCSS_CACHE_READ_ONLY: "0",
    }),
  ).toEqual(["/generation", "0"]);
});

test("the repository lint refuses a missing cache without any env", async () => {
  const cache = await mkdtemp(path.join(tmpdir(), "stella-tailwind-empty-"));
  try {
    const child = Bun.spawn(
      [
        "bun",
        "lint",
        "--no-script",
        "--flavor=oxlint",
        "-c",
        "oxlint.config.ts",
        "--format",
        "json",
        "apps/playground/src/App.tsx",
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) => name !== "OXLINT_TAILWINDCSS_CACHE_READ_ONLY",
            ),
          ),
          OXLINT_TAILWINDCSS_CACHE_DIR: cache,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    const messages = v
      .parse(report, JSON.parse(stdout))
      .diagnostics.map(({ message }) => message);
    expect(
      messages.some((message) =>
        message.includes("Tailwind cache is incomplete: missing snapshot"),
      ),
    ).toBe(true);
    expect(await readdir(cache)).toEqual([]);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});

test("the cache is a derived output with every Tailwind entry point as input", () => {
  const generator = GENERATORS.find(({ id }) => id === "tailwind-class-cache");
  expect(generator?.outputKind).toBe("derived");
  expect(generator?.selectsConsumers).toBe(false);
  expect(tailwindEntryPoints.map(({ root }) => root)).toContain("apps/landing");
  for (const { root } of tailwindEntryPoints) {
    expect(
      generator?.inputs.some((input) => input.startsWith(`${root}/`)),
    ).toBe(true);
  }
  expect(generator?.inputs).toContain("oxlint.config.ts");
  const turbo = readFileSync(path.join(repositoryRoot, "turbo.json"), "utf-8");
  expect(turbo).toContain('"//#generate:tailwind-cache"');
  expect(turbo).toContain('"outputs": ["$TURBO_ROOT$/.tailwind-cache/**"]');
  const autofix = readFileSync(
    path.join(repositoryRoot, ".github/workflows/autofix.yml"),
    "utf-8",
  );
  expect(autofix).toContain(
    'bun "$GITHUB_WORKSPACE/scripts/generate-tailwind-classes.ts" --write',
  );
  const tracked = trackedPaths(repositoryRoot, {
    pathspecs: [".tailwind-cache"],
  });
  expect(tracked).toBeArray();
  expect(tracked).toEqual([]);
});

test("CI lint jobs reuse the producer's cache instead of filling it beside lint", () => {
  // The generated-sources producer fills the cache alone on its runner and
  // ships it; every lint job restores it and runs no cache-filling pass.
  expect(CI_GENERATED_DIRECTORIES).toContain(TAILWIND_CLASS_CACHE);
  expect(
    GENERATORS.find(({ id }) => id === "tailwind-class-cache")?.write,
  ).toEqual(TAILWIND_CLASS_CACHE.command);
  expect(TAILWIND_LINT_CACHE_DIR).toBe(
    path.join(repositoryRoot, TAILWIND_CLASS_CACHE.directory),
  );
  expect(generatedCache).toBe(TAILWIND_LINT_CACHE_DIR);
  // `--write` consults the prepared sources before any lint pass: a manifest
  // configured for another checkout stops it before it starts oxlint.
  const elsewhere = path.join(tmpdir(), "other-checkout", "manifest.json");
  const generated = Bun.spawnSync(
    ["bun", "scripts/generate-tailwind-classes.ts", "--write"],
    {
      cwd: repositoryRoot,
      env: { ...process.env, CI_GENERATED_SOURCES_MANIFEST: elsewhere },
    },
  );
  expect(generated.exitCode).not.toBe(0);
  expect(generated.stderr.toString()).toContain(
    "Generated source manifest must belong to this checkout",
  );
});

test("derived cache keeps the generator's compact form", async () => {
  // The generator writes compact JSON; a formatter rewriting these files on
  // commit would make every --check report them stale.
  const names = await readdir(generatedCache);
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const text = await readFile(path.join(generatedCache, name), "utf-8");
    expect({ name, text }).toEqual({
      name,
      text: `${JSON.stringify(JSON.parse(text))}\n`,
    });
  }
});

test("read-only lint reports a missing snapshot once per design-system rule", async () => {
  const cache = await mkdtemp(
    path.join(tmpdir(), "stella-tailwind-empty-cache-"),
  );
  try {
    const result = await lintFixture({
      cache,
      source: 'export const A = () => <div className="flex p-2 text-sm" />;\n',
    });
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics).toHaveLength(2);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.message).toContain(
        "bun scripts/generate-tailwind-classes.ts --write",
      );
    }
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});

test("read-only branches reject worker fallback", async () => {
  // The patch the root manifest applies, whatever plugin version it targets.
  const { patchedDependencies } = v.parse(
    v.object({ patchedDependencies: v.record(v.string(), v.string()) }),
    JSON.parse(
      await readFile(path.join(repositoryRoot, "package.json"), "utf-8"),
    ),
  );
  const patchPath = Object.entries(patchedDependencies).find(([spec]) =>
    spec.startsWith("oxlint-tailwindcss@"),
  )?.[1];
  if (patchPath === undefined) {
    throw new Error("package.json applies no oxlint-tailwindcss patch");
  }
  const patch = await readFile(path.join(repositoryRoot, patchPath), "utf-8");
  expect(patch).toContain(
    "if (CACHE_READ_ONLY) throw readOnlyCacheError(`missing snapshot",
  );
  expect(patch).toContain(
    "if (CACHE_READ_ONLY) throw this.remember(cssPath, readOnlyCacheError",
  );
  // A read-only pass collects a missing declaration answer when asked to and
  // otherwise fails, in both builds: oxlint loads the plugin through its
  // require entry, and the generator imports the ES module.
  const collectOrFail =
    '+\t\tif (CACHE_COLLECT_FILE !== "") return collectDeclarationQuestions(cssPath, pending);\n+\t\tthrow readOnlyCacheError(`missing declaration answer';
  expect(patch.split(collectOrFail).length - 1).toBe(2);
});

// Generation stalled only in the one lint pass that started Tailwind workers
// and blocked oxlint's JavaScript thread on them. Its lint passes now run
// read-only, write down what they cannot answer, and the answers are computed
// in the generator's own thread.
test("a generation lint pass starts no worker and writes down the classes it cannot answer", async () => {
  const cache = await mkdtemp(path.join(tmpdir(), "stella-tailwind-collect-"));
  try {
    const stylesheet = path.join(repositoryRoot, "apps/web/src/styles/app.css");
    const snapshot = path.basename(cacheArtifactPaths(stylesheet).json);
    await cp(path.join(generatedCache, snapshot), path.join(cache, snapshot));
    const collect = path.join(cache, "collected.jsonl");
    const source =
      'export const A = () => <div className="flex w-[13px] mt-[7px]" />;\n';
    const collecting = await lintFixture({ cache, source, collect });
    expect(collecting.stderr).not.toContain("Worker");
    expect(
      tailwindFailureMessages(
        collecting.diagnostics.map(({ message }) => message),
      ),
    ).toEqual([]);
    const missing = parseCollectedClasses(await readFile(collect, "utf-8"));
    expect([...missing.keys()]).toEqual([stylesheet]);
    expect(missing.get(stylesheet)).toEqual(
      expect.arrayContaining(["mt-[7px]", "w-[13px]"]),
    );
    await writeDeclarationAnswers(
      stylesheet,
      missing.get(stylesheet) ?? [],
      cache,
    );
    const answered = await lintFixture({ cache, source });
    expect(
      tailwindFailureMessages(
        answered.diagnostics.map(({ message }) => message),
      ),
    ).toEqual([]);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});

test.each([
  { name: "direct export", target: "./theme.css" },
  { name: "style export", target: { style: "./theme.css" } },
  {
    name: "style and default exports",
    target: { style: "./theme.css", default: "./unused.css" },
  },
])(
  "a workspace stylesheet with $name is part of the snapshot key",
  async ({ target }) => {
    // A workspace package changes without a new version, so the key reads the
    // stylesheet itself and what it imports; otherwise an edited shared theme
    // keeps the old snapshot name and the cache check passes on stale data.
    const workspace = await mkdtemp(
      path.join(repositoryRoot, ".tailwind-workspace-key-"),
    );
    try {
      const ui = path.join(workspace, "packages/ui");
      await Bun.write(
        path.join(ui, "package.json"),
        JSON.stringify({
          name: "@fixture/ui",
          exports: { "./theme.css": target },
        }),
      );
      await Bun.write(
        path.join(ui, "theme.css"),
        '@import "./extra.css";\n@theme { --color-shared: red; }\n',
      );
      await Bun.write(path.join(ui, "extra.css"), "@utility one { top: 0; }\n");
      await mkdir(path.join(workspace, "node_modules/@fixture"), {
        recursive: true,
      });
      await symlink(ui, path.join(workspace, "node_modules/@fixture/ui"));
      const entry = path.join(workspace, "app/app.css");
      await Bun.write(entry, '@import "@fixture/ui/theme.css";\n');
      const key = () => path.basename(cacheArtifactPaths(entry).json);
      const original = key();
      await Bun.write(
        path.join(ui, "theme.css"),
        '@import "./extra.css";\n@theme { --color-shared: blue; }\n',
      );
      const themeEdited = key();
      await Bun.write(
        path.join(ui, "extra.css"),
        "@utility one { top: 1px; }\n",
      );
      const importEdited = key();
      expect(new Set([original, themeEdited, importEdited]).size).toBe(3);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  },
);

test("the generation config sees every Tailwind rule the repository lint enables", () => {
  // lint/tailwind/oxlint.config.ts copies the Tailwind rules of oxlint.config.ts
  // and its overrides; a preset naming one would escape it.
  expect(JSON.stringify(oxlintConfig.extends)).not.toContain('"tailwindcss/');
  const repository: LintConfig = oxlintConfig;
  const generation: LintConfig = tailwindConfig;
  const scopes = (config: LintConfig) =>
    [
      ...Object.entries(config.rules ?? {}).map(([rule, value]) => ({
        scope: "*",
        rule,
        value,
      })),
      ...(config.overrides ?? []).flatMap(({ files, excludeFiles, rules }) =>
        Object.entries(rules ?? {}).map(([rule, value]) => ({
          scope: JSON.stringify([files, excludeFiles ?? []]),
          rule,
          value,
        })),
      ),
    ].filter(({ rule }) => rule.startsWith("tailwindcss/"));
  expect(scopes(generation).length).toBeGreaterThan(0);
  expect(scopes(generation)).toEqual(
    scopes({
      ...repository,
      overrides: repository.overrides?.map(nestedScope) ?? [],
    }),
  );
  expect(generation.jsPlugins).toEqual(["oxlint-tailwindcss"]);
  expect(generation.ignorePatterns).toEqual(repository.ignorePatterns);
  expect(generation.settings).toEqual({
    tailwindcss: repository.settings?.tailwindcss,
  });
});

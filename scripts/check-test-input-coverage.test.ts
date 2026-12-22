import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkTestInputCoverage,
  classifyTarget,
  expandBraces,
  literalTargets,
  matchesRootInput,
  readStringLiterals,
  readTestInputs,
} from "./check-test-input-coverage.ts";
import {
  readCallArguments,
  readTestSelectionInputs,
} from "./test-input-readers";
import { scopeFilters } from "./test-scope.ts";

test("call arguments stop at the first complete call before chained source", () => {
  expect(
    readCallArguments(
      '(join("docs", directory), { mode: "read" }).scanSync({ cwd: root }); next("elsewhere.md")',
    ),
  ).toEqual(['join("docs", directory)', '{ mode: "read" }']);
});

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const write = (root: string, file: string, contents: string) => {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
};

type Fixture = {
  /** turbo.json `tasks` entries, keyed by task id. */
  readonly tasks: Record<
    string,
    {
      readonly dependsOn?: readonly string[];
      readonly inputs: readonly string[];
    }
  >;
  readonly files: Record<string, string>;
};

/**
 * A miniature repository: two apps, one package `alpha` depends on, and a root
 * config file that tests read.
 */
const createRoot = ({ files, tasks }: Fixture): string => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-test-inputs-"));
  roots.push(root);

  write(
    root,
    "turbo.json",
    JSON.stringify({
      // A comment is legal in turbo.json, so the parser must tolerate one.
      tasks: { test: { inputs: ["$TURBO_DEFAULT$"] }, ...tasks },
    }),
  );
  write(root, "lint.config.ts", "export default {};\n");
  write(
    root,
    "apps/alpha/package.json",
    JSON.stringify({
      dependencies: { "@stll/shared": "workspace:*" },
      name: "@stll/alpha",
    }),
  );
  write(root, "apps/beta/package.json", JSON.stringify({ name: "@stll/beta" }));
  write(
    root,
    "packages/shared/package.json",
    JSON.stringify({ name: "@stll/shared" }),
  );
  write(root, "apps/beta/src/route.ts", "export const route = 1;\n");
  write(root, "packages/shared/src/index.ts", "export const shared = 1;\n");
  for (const [file, contents] of Object.entries(files)) {
    write(root, file, contents);
  }
  return root;
};

test("classification keys extending a file path are absent targets", () => {
  const root = createRoot({
    tasks: {},
    files: { ".github/workflows/ci.yml": "jobs: {}" },
  });
  for (const suffix of ["job", "job/step"]) {
    expect(
      classifyTarget({
        candidate: {
          path: `.github/workflows/ci.yml/${suffix}`,
          fromGlob: false,
        },
        packageDir: "apps/alpha",
        root,
        testDir: "apps/alpha/src",
      }),
    ).toEqual({ type: "absent" });
  }
});

describe("string literals", () => {
  test("tags each literal with the innermost enclosing call", () => {
    const literals = readStringLiterals(
      'readFileSync(path.join(root, "apps/beta/src/route.ts"));\n' +
        'expect(source).toContain("apps/beta/src/route.ts");\n',
    );

    expect(literals).toEqual([
      { callee: "join", line: 1, value: "apps/beta/src/route.ts" },
      { callee: "toContain", line: 2, value: "apps/beta/src/route.ts" },
    ]);
  });

  test("skips comments, regular expressions, and JSX prose", () => {
    const literals = readStringLiterals(
      '// read("apps/beta/commented.ts")\n' +
        "const pattern = /[\"']apps\\/beta[\"']/u;\n" +
        "const node = <p>don't read apps/beta</p>;\n" +
        'read("apps/beta/real.ts");\n',
    );

    expect(literals.map(({ value }) => value)).toEqual(["apps/beta/real.ts"]);
  });

  test("drops a template literal that is built at run time", () => {
    const literals = readStringLiterals(
      `read(\`apps/\${name}/src/route.ts\`);\nread(\`apps/beta/src/route.ts\`);\n`,
    );

    expect(literals.map(({ value }) => value)).toEqual([
      "apps/beta/src/route.ts",
    ]);
  });
});

describe("literal targets", () => {
  test("expands brace alternatives", () => {
    expect(expandBraces("{apps,packages}/**/*.test.{ts,tsx}")).toEqual([
      "apps/**/*.test.ts",
      "apps/**/*.test.tsx",
      "packages/**/*.test.ts",
      "packages/**/*.test.tsx",
    ]);
  });

  test("stops expanding at the cap", () => {
    const expanded = expandBraces("{a,b,c}".repeat(40));
    expect(expanded).toHaveLength(64);
    expect(expanded.at(0)).toBe("a".repeat(40));
    expect(expanded.at(1)).toBe(`${"a".repeat(39)}b`);
  });

  test("reduces a glob to the tree it scans", () => {
    expect(literalTargets("{apps,packages}/**/*.test.ts")).toEqual([
      { fromGlob: true, path: "apps" },
      { fromGlob: true, path: "packages" },
    ]);
  });

  test("bounds a product of many brace alternatives before materializing it", () => {
    const expansions = expandBraces("{a,b}".repeat(80));
    expect(expansions).toHaveLength(64);
    expect(new Set(expansions).size).toBe(64);
    expect(expansions.at(0)).toBe("a".repeat(80));
    expect(expansions.at(-1)).toBe("a".repeat(74) + "b".repeat(6));
  });

  test("a wildcard with no directory before it names no path", () => {
    expect(literalTargets("**/*.ts")).toEqual([]);
    expect(literalTargets("apps*")).toEqual([]);
  });

  test("keeps a plain path as itself", () => {
    expect(literalTargets("apps/beta/src/route.ts")).toEqual([
      { fromGlob: false, path: "apps/beta/src/route.ts" },
    ]);
  });
});

describe("target classification", () => {
  const root = createRoot({ files: {}, tasks: {} });
  const classify = (candidate: string, fromGlob = false) =>
    classifyTarget({
      candidate: { fromGlob, path: candidate },
      packageDir: "apps/alpha",
      root,
      testDir: "apps/alpha/src",
    });

  test("resolves against the package before the repository", () => {
    expect(classify("package.json").type).toBe("package-local");
  });

  test("dotenv fixture names do not become source reads when local env exists", () => {
    const names = [".env", ".env.local", ".env.test", ".env.production"];
    // Directory listings are cached per path, so the env files exist in a
    // root of their own before the first lookup, whatever order tests run in.
    const envRoot = createRoot({
      files: Object.fromEntries(names.map((name) => [name, "LOCAL_FIXTURE=1"])),
      tasks: {},
    });
    const classifyInEnvRoot = (candidate: string) =>
      classifyTarget({
        candidate: { fromGlob: false, path: candidate },
        packageDir: "apps/alpha",
        root: envRoot,
        testDir: "apps/alpha/src",
      });
    for (const name of names) {
      expect(classifyInEnvRoot(name).type).toBe("absent");
      expect(classifyInEnvRoot(`../../../${name}`)).toEqual({
        target: name,
        type: "repository",
      });
    }
  });

  test("reports a path owned by another package", () => {
    expect(classify("apps/beta/src/route.ts")).toEqual({
      target: "apps/beta/src/route.ts",
      type: "repository",
    });
  });

  test("resolves a relative specifier from the test file's directory", () => {
    expect(classify("./types").type).toBe("package-local");
    expect(classify("..").type).toBe("package-local");
    expect(classify("../../beta/src/route.ts")).toEqual({
      target: "apps/beta/src/route.ts",
      type: "repository",
    });
    expect(classify("../../beta/src/missing.ts").type).toBe("absent");
    expect(classify("../../../../outside").type).toBe("absent");
  });

  test("ignores a value that only looks like a path", () => {
    expect(classify("apps/beta/missing.ts").type).toBe("absent");
    // `apps` names a real directory, but a bare word is a value until a glob
    // says it is a tree.
    expect(classify("apps").type).toBe("absent");
    expect(classify("apps", true)).toEqual({
      target: "apps",
      type: "repository",
    });
  });
});

describe("turbo test inputs", () => {
  test("reads the root inputs of each package test task", () => {
    const root = createRoot({
      files: {},
      tasks: {
        "@stll/alpha#test": {
          inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/lint.config.ts"],
        },
      },
    });

    expect([...readTestInputs(root)]).toEqual([
      ["@stll/alpha", ["lint.config.ts"]],
    ]);
  });

  test("selects a package by the test:* tasks its test task depends on", () => {
    const root = createRoot({
      files: {},
      tasks: {
        test: { dependsOn: ["transit", "test:model"], inputs: [] },
        "test:model": { inputs: ["$TURBO_ROOT$/scripts/run-model.ts"] },
        "@stll/own#test": {
          dependsOn: ["test:model", "generate:types"],
          inputs: ["$TURBO_ROOT$/lint.config.ts"],
        },
        "@stll/own#test:model": {
          inputs: ["$TURBO_ROOT$/scripts/own-model.ts"],
        },
        "generate:types": { inputs: ["$TURBO_ROOT$/scripts/generate.ts"] },
      },
    });
    const scripts = new Set(["test", "test:model"]);

    expect([
      ...readTestSelectionInputs(root, [
        { name: "@stll/shared", scripts },
        { name: "@stll/own", scripts },
        { name: "@stll/without-models", scripts: new Set(["test"]) },
      ]),
    ]).toEqual([
      ["@stll/shared", ["scripts/run-model.ts"]],
      ["@stll/own", ["lint.config.ts", "scripts/own-model.ts"]],
    ]);
  });

  test("matches an exact path and a subtree, not a sibling", () => {
    expect(matchesRootInput("lint.config.ts", "lint.config.ts")).toBe(true);
    expect(matchesRootInput("apps/beta/src/route.ts", "apps/beta/**")).toBe(
      true,
    );
    expect(matchesRootInput("apps/beta", "apps/beta/**")).toBe(true);
    // A tree-wide read is not covered by an input over one of its branches.
    expect(matchesRootInput("apps", "apps/beta/**")).toBe(false);
    expect(matchesRootInput("apps/gamma/src/route.ts", "apps/beta/**")).toBe(
      false,
    );
  });
});

describe("test input coverage", () => {
  const reading = 'readFileSync(path.join(root, "apps/beta/src/route.ts"));\n';

  test("fails an undeclared read of another package", async () => {
    const root = createRoot({
      files: { "apps/alpha/src/guard.test.ts": reading },
      tasks: {},
    });
    const errors = await checkTestInputCoverage(root);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain("apps/alpha/src/guard.test.ts:1");
    expect(errors.at(0)).toContain("$TURBO_ROOT$/apps/beta/src/route.ts");
    expect(errors.at(0)).toContain("move the assertion into the package");
  });

  test("accepts the read once turbo.json declares it", async () => {
    const root = createRoot({
      files: { "apps/alpha/src/guard.test.ts": reading },
      tasks: {
        "@stll/alpha#test": {
          inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/apps/beta/**"],
        },
      },
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("counts a read a shared test helper makes on a test's behalf", async () => {
    const root = createRoot({
      files: { "apps/alpha/src/tests/helpers/fixtures.ts": reading },
      tasks: {},
    });
    const errors = await checkTestInputCoverage(root);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      "apps/alpha/src/tests/helpers/fixtures.ts:1",
    );
  });

  test("counts local static, re-exported, and dynamic module imports", async () => {
    const root = createRoot({
      files: {
        "scripts/static-helper.ts": "export const value = 1;\n",
        "scripts/reexported-helper.ts": "export const value = 2;\n",
        "scripts/dynamic-helper.ts": "export const value = 3;\n",
        "apps/alpha/src/guard.test.ts": [
          'import { value as staticValue } from "../../../scripts/static-helper";',
          'export { value } from "../../../scripts/reexported-helper.ts";',
          'const dynamicValue = await import("../../../scripts/dynamic-helper");',
          "expect([staticValue, dynamicValue]).toBeDefined();",
        ].join("\n"),
      },
      tasks: {},
    });

    const errors = await checkTestInputCoverage(root);
    expect(errors).toHaveLength(3);
    expect(errors.join("\n")).toContain("scripts/static-helper.ts");
    expect(errors.join("\n")).toContain("scripts/reexported-helper.ts");
    expect(errors.join("\n")).toContain("scripts/dynamic-helper.ts");
  });

  test("matches extensionless module imports to their declared source inputs", async () => {
    const root = createRoot({
      files: {
        "scripts/helper.ts": "export const value = 1;\n",
        "apps/alpha/src/guard.test.ts":
          'import { value } from "../../../scripts/helper";\n' +
          "expect(value).toBeDefined();\n",
      },
      tasks: {
        "@stll/alpha#test": {
          inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/scripts/helper.ts"],
        },
      },
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("leaves an unresolved local import to the test runner", async () => {
    const root = createRoot({
      files: {
        "apps/alpha/src/guard.test.ts": 'import "../../../scripts/missing";\n',
      },
      tasks: {},
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("ignores a read of a workspace dependency, which Turbo already selects", async () => {
    const root = createRoot({
      files: {
        "apps/alpha/src/guard.test.ts":
          'readFileSync(path.join(root, "packages/shared/src/index.ts"));\n',
      },
      tasks: {},
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("counts an explicitly declared read of a workspace dependency", async () => {
    const root = createRoot({
      files: {
        "apps/alpha/src/guard.test.ts":
          'readFileSync(path.join(root, "packages/shared/src/index.ts"));\n',
      },
      tasks: {
        "@stll/alpha#test": {
          inputs: ["$TURBO_ROOT$/packages/shared/src/**"],
        },
      },
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("ignores a path compared by a matcher rather than read", async () => {
    const root = createRoot({
      files: {
        "apps/alpha/src/guard.test.ts": [
          'expect(config).toContain("apps/beta/src/route.ts");',
          'expect(config).toMatchInlineSnapshot("apps/beta/src/route.ts");',
          'expect(config).toMatchSnapshot("apps/beta/src/route.ts");',
        ].join("\n"),
      },
      tasks: {},
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("ignores a path-shaped value the test writes into a temporary fixture", async () => {
    const root = createRoot({
      files: {
        "apps/alpha/src/workspace.test.ts": [
          "const tmp = mkdtempSync(path.join(tmpdir(), 'fixture-'));",
          "const workspace = path.join(tmp, 'workspace');",
          "writeFileSync(",
          "  path.join(workspace, 'package.json'),",
          '  JSON.stringify({ private: true, workspaces: ["apps/*"] }),',
          ");",
          'const manifest = { workspaces: ["packages/*", "apps/beta"] };',
          "await Bun.write(path.join(workspace, 'b.json'), JSON.stringify(manifest));",
          'writeFile(path.join(workspace, "c.txt"), "apps/beta/src/route.ts");',
          'mkdirSync(path.join(workspace, "apps/beta/src"), { recursive: true });',
        ].join("\n"),
      },
      tasks: {},
    });

    expect(await checkTestInputCoverage(root)).toEqual([]);
  });

  test("still counts a read that sits beside or inside fixture data", async () => {
    const root = createRoot({
      files: {
        "apps/alpha/src/workspace.test.ts": [
          "const tmp = mkdtempSync(path.join(tmpdir(), 'fixture-'));",
          // The data of a write is a read when another call produces it.
          'writeFileSync(path.join(tmp, "a"), readFileSync(path.join(root, "apps/beta/src/route.ts")));',
          // A fixture object that is also handed to anything else is a read.
          'const manifest = { workspaces: ["packages/*"] };',
          "writeFileSync(path.join(tmp, 'b.json'), JSON.stringify(manifest));",
          "scanWorkspaces(manifest);",
          // A join under a parameter may be under the repository.
          'const read = (base: string) => readFileSync(path.join(base, "lint.config.ts"));',
          // So is a join under a name that is not only ever temporary.
          "let dir = tmpdir();",
          "dir = repoRoot;",
          'readFileSync(path.join(dir, "apps/beta/src/route.ts"));',
          // The destination of a write stays a path.
          'writeFileSync("apps/beta/src/route.ts", "export {};");',
        ].join("\n"),
      },
      tasks: {},
    });
    const errors = await checkTestInputCoverage(root);

    expect(errors.map((error) => error.slice(0, error.indexOf(",")))).toEqual([
      'apps/alpha/src/workspace.test.ts:2 reads "apps/beta/src/route.ts" (apps/beta/src/route.ts)',
      'apps/alpha/src/workspace.test.ts:3 reads "packages/*" (packages)',
      'apps/alpha/src/workspace.test.ts:6 reads "lint.config.ts" (lint.config.ts)',
      'apps/alpha/src/workspace.test.ts:9 reads "apps/beta/src/route.ts" (apps/beta/src/route.ts)',
      'apps/alpha/src/workspace.test.ts:10 reads "apps/beta/src/route.ts" (apps/beta/src/route.ts)',
    ]);
  });

  test("counts a file the package's test script runs", async () => {
    const files = {
      "apps/alpha/package.json": JSON.stringify(
        {
          dependencies: { "@stll/shared": "workspace:*" },
          name: "@stll/alpha",
          scripts: {
            prepare: "bun ../../lint.config.ts --out=../../apps/beta/src",
            test: "bun run prepare && bun test",
            unrelated: "bun ../../apps/beta/src/route.ts",
          },
        },
        null,
        2,
      ),
    };
    const errors = await checkTestInputCoverage(
      createRoot({ files, tasks: {} }),
    );

    expect(errors.map((error) => error.slice(0, error.indexOf(",")))).toEqual([
      'apps/alpha/package.json:7 reads "../../lint.config.ts" (lint.config.ts)',
      'apps/alpha/package.json:7 reads "../../apps/beta/src" (apps/beta/src)',
    ]);
    expect(
      await checkTestInputCoverage(
        createRoot({
          files,
          tasks: {
            "@stll/alpha#test": {
              inputs: [
                "$TURBO_ROOT$/lint.config.ts",
                "$TURBO_ROOT$/apps/beta/**",
              ],
            },
          },
        }),
      ),
    ).toEqual([]);
  });

  test("fails an input no test reads any more, so the list can only shrink", async () => {
    const root = createRoot({
      files: { "apps/alpha/src/guard.test.ts": "expect(1).toBe(1);\n" },
      tasks: {
        "@stll/alpha#test": {
          inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/apps/beta/**"],
        },
      },
    });
    const errors = await checkTestInputCoverage(root);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain("no test in apps/alpha reads any more");
  });

  test("an input a root module the test imports reads or imports stays declared", async () => {
    const files = {
      "apps/alpha/src/guard.test.ts":
        'import { scopes } from "../../../scripts/scopes.ts";\nexpect(scopes).toBeDefined();\n',
      "scripts/scopes.ts":
        'import { readdirSync } from "node:fs";\nimport { policy } from "./scope-policy.ts";\nexport const scopes = [policy, readdirSync("scripts/scope-files")];\n',
      "scripts/scope-policy.ts": "export const policy = 1;\n",
      "scripts/scope-files/one.json": "{}\n",
    };
    expect(
      await checkTestInputCoverage(
        createRoot({
          files,
          tasks: {
            "@stll/alpha#test": {
              inputs: [
                "$TURBO_DEFAULT$",
                "$TURBO_ROOT$/scripts/scopes.ts",
                "$TURBO_ROOT$/scripts/scope-policy.ts",
                "$TURBO_ROOT$/scripts/scope-files/**",
              ],
            },
          },
        }),
      ),
    ).toEqual([]);
    // What the root module imports and reads needs an input like the test's
    // own import.
    const errors = await checkTestInputCoverage(
      createRoot({
        files,
        tasks: { "@stll/alpha#test": { inputs: ["$TURBO_DEFAULT$"] } },
      }),
    );
    expect(errors).toHaveLength(3);
    expect(errors.join("\n")).toContain("(scripts/scopes.ts)");
    expect(errors.join("\n")).toContain(
      "apps/alpha/src/guard.test.ts runs scripts/scopes.ts reads ./scope-policy.ts (scripts/scope-policy.ts)",
    );
    expect(errors.join("\n")).toContain("(scripts/scope-files)");
  });

  const rootModuleErrors = async (
    module: string,
    extra: Record<string, string> = {},
    undeclared: Record<string, string> = {},
  ) =>
    await checkTestInputCoverage(
      createRoot({
        files: {
          "apps/alpha/src/guard.test.ts":
            'import { scopes } from "../../../scripts/scopes.ts";\nexpect(scopes).toBeDefined();\n',
          "scripts/scopes.ts": module,
          "scripts/scope-files/one.json": "{}\n",
          "scripts/scope-files/two.json": "{}\n",
          "scripts/scope-files/schema.sql": "select 1;\n",
          ...extra,
          ...undeclared,
        },
        tasks: {
          "@stll/alpha#test": {
            inputs: [
              "$TURBO_DEFAULT$",
              ...["scripts/scopes.ts", ...Object.keys(extra)].map(
                (file) => `$TURBO_ROOT$/${file}`,
              ),
            ],
          },
        },
      }),
    );

  test("a path a root module only holds as data is no read", async () => {
    expect(
      await rootModuleErrors(
        'export const scopes = { files: ["scripts/scope-files/one.json"] };\nexport const config = defineConfig({ overrides: [{ files: ["scripts/scope-files"] }] });\n',
      ),
    ).toEqual([]);
    // A count keeps nothing of the array or the string it is read from.
    expect(
      await rootModuleErrors(
        'import { load } from "./loader.ts";\nconst files = ["scripts/scope-files/one.json"];\nexport const scopes = load(files.length, "scripts/scope-files/two.json".length);\n',
      ),
    ).toEqual([]);
    // The same path handed to a call is a read the test needs declared.
    expect(
      (
        await rootModuleErrors(
          'export const scopes = defineConfig("scripts/scope-files/one.json");\n',
        )
      ).join("\n"),
    ).toContain("(scripts/scope-files/one.json)");
  });

  test("a path a root module passes to a call of its own stays a read", async () => {
    for (const module of [
      'import { load } from "./loader.ts";\nexport const scopes = load("scripts/scope-files/one.json");\n',
      'import { load } from "./loader.ts";\nconst file = "scripts/scope-files/one.json";\nexport const scopes = load(file);\n',
      'import { load } from "./loader.ts";\nconst files = ["scripts/scope-files/one.json"];\nexport const scopes = files.map(load);\n',
      'import { load } from "./loader.ts";\nexport const scopes = [];\nfor (const file of ["scripts/scope-files/one.json"]) scopes.push(load(file));\n',
      'import { load } from "./loader.ts";\nexport const scopes = (file = "scripts/scope-files/one.json") => load(file);\n',
      'import { load } from "./loader.ts";\nexport const scopes = load(process.argv[2] ?? "scripts/scope-files/one.json");\n',
      'import { load } from "./loader.ts";\nexport const scopes = load(...["scripts/scope-files/one.json"]);\n',
      'import { load } from "./loader.ts";\nconst files = { one: "scripts/scope-files/one.json" };\nexport const scopes = load(files.one);\n',
      'import { load } from "./loader.ts";\nconst files = ["scripts/scope-files/one.json"];\nexport const scopes = load(files[0]);\n',
      'import { load } from "./loader.ts";\nconst files = { all: ["scripts/scope-files/one.json"] };\nexport const scopes = [];\nfor (const file of files.all) scopes.push(load(file));\n',
      'import { load } from "./loader.ts";\nconst files = ["scripts/scope-files/one.json"];\nexport const scopes = files.toSorted().map(load);\n',
      'import { load } from "./loader.ts";\nconst [file] = ["scripts/scope-files/one.json"];\nexport const scopes = load(file);\n',
      `import { load } from "./loader.ts";\nconst dir = "scripts/scope-files";\nexport const scopes = load(\`\${dir}/one.json\`);\n`,
      'import { load } from "./loader.ts";\nexport const scopes = load(["scripts/scope-files", "one.json"].join("/"));\n',
      'import { load } from "./loader.ts";\nconst list = () => ["scripts/scope-files/one.json"];\nexport const scopes = list().map(load);\n',
      'import { load } from "./loader.ts";\nlet file;\nfile = "scripts/scope-files/one.json";\nexport const scopes = load(file);\n',
      'import { load } from "./loader.ts";\nlet file;\nfile ??= "scripts/scope-files/one.json";\nexport const scopes = load(file);\n',
      'import { load } from "./loader.ts";\nexport const scopes = "scripts/scope-files/one.json".split("|").map(load);\n',
      'import { load } from "./loader.ts";\nconst config = { includes: "scripts/scope-files/one.json" };\nexport const scopes = load(config.includes);\n',
      'import { load } from "./loader.ts";\nconst config = { size: "scripts/scope-files/one.json" };\nexport const scopes = load(config.size);\n',
      'import { load } from "./loader.ts";\nclass Scopes { static file = "scripts/scope-files/one.json"; }\nexport const scopes = load(Scopes.file);\n',
    ]) {
      // The directory a joined or embedded path starts from is the read.
      expect((await rootModuleErrors(module)).join("\n"), module).toMatch(
        /reads \S+ \(scripts\/scope-files(?:\/one\.json)?\)/u,
      );
    }
  });

  test("a root module that opens files reads every path it names", async () => {
    for (const opener of [
      'import { existsSync } from "node:fs";\n',
      'import { execFileSync } from "node:child_process";\n',
      'import fs = require("node:fs");\n',
      "const opened = Bun.file;\n",
      "const { file } = Bun;\n",
      "const opened = globalThis.Bun.file;\n",
      "const load = createRequire(import.meta.url);\n",
      'export { readFileSync } from "node:fs";\n',
    ]) {
      expect(
        (
          await rootModuleErrors(
            `${opener}export const scopes = ["scripts/scope-files/one.json"];\n`,
          )
        ).join("\n"),
        opener,
      ).toContain("(scripts/scope-files/one.json)");
    }
  });

  test("a path a module that reads files takes from a root module and passes to a call stays a read", async () => {
    const paths =
      'export const FILES = ["scripts/scope-files/one.json"];\nexport const LABELS = ["scripts/scope-files/two.json"];\n';
    const named = (
      await rootModuleErrors(
        'import { readFileSync } from "node:fs";\nimport { FILES, LABELS } from "./paths.ts";\nexport const scopes = { files: FILES.map((file) => readFileSync(file)), LABELS };\n',
        { "scripts/paths.ts": paths },
      )
    ).join("\n");
    expect(named).toContain("(scripts/scope-files/one.json)");
    // A name the reader only holds as a value stays data.
    expect(named).not.toContain("(scripts/scope-files/two.json)");
    // A module that cannot open files may still hand the path to a function
    // that does, and a path held in an exported object is passed on with it.
    expect(
      (
        await rootModuleErrors(
          'import { load } from "./loader.ts";\nimport { CONFIG } from "./paths.ts";\nexport const scopes = load(CONFIG.files[0]);\n',
          {
            "scripts/paths.ts":
              'export const CONFIG = { files: ["scripts/scope-files/one.json"] };\n',
          },
        )
      ).join("\n"),
    ).toContain("(scripts/scope-files/one.json)");
    // A name passed straight to a call, or assigned on into a field, is
    // passed on too.
    for (const reader of [
      'import { readFileSync } from "node:fs";\nimport { FILES } from "./paths.ts";\nexport const scopes = readFileSync(FILES);\n',
      'import { load } from "./loader.ts";\nimport { FILES } from "./paths.ts";\nconst config = {};\nconfig.files = FILES;\nexport const scopes = load(config.files);\n',
    ]) {
      expect(
        (await rootModuleErrors(reader, { "scripts/paths.ts": paths })).join(
          "\n",
        ),
        reader,
      ).toContain("(scripts/scope-files/one.json)");
    }
    // A whole-module import may pass on any value.
    expect(
      (
        await rootModuleErrors(
          'import { readFileSync } from "node:fs";\nimport * as paths from "./paths.ts";\nexport const scopes = readFileSync(paths.FILES[0]);\n',
          { "scripts/paths.ts": paths },
        )
      ).join("\n"),
    ).toContain("(scripts/scope-files/two.json)");
  });

  test("a module a root module loads stays a read", async () => {
    expect(
      (
        await rootModuleErrors(
          'import schema from "./scope-files/schema.sql" with { type: "text" };\nexport const scopes = schema;\n',
        )
      ).join("\n"),
    ).toContain("(scripts/scope-files/schema.sql)");
    // An index import by its directory is followed as an import of the
    // index, not read as the whole directory.
    const directoryImports =
      'import { here } from ".";\nimport { up } from "..";\nimport { again } from "./";\nexport const scopes = [here, up, again];\n';
    const indexes = {
      "index.ts": "export const up = 1;\n",
      "scripts/index.ts": "export const here = 1;\nexport const again = 2;\n",
    };
    expect(await rootModuleErrors(directoryImports, indexes)).toEqual([]);
    const undeclared = (
      await rootModuleErrors(directoryImports, {}, indexes)
    ).join("\n");
    expect(undeclared).toContain("(index.ts)");
    expect(undeclared).toContain("(scripts/index.ts)");
    expect(undeclared).not.toContain("(scripts)");
  });

  test("every module that reads a target is named in its diagnostic", async () => {
    const errors = await rootModuleErrors(
      'import { readFileSync } from "node:fs";\nimport { other } from "./other.ts";\nexport const scopes = [other, readFileSync("scripts/scope-files/one.json")];\n',
      {
        "scripts/other.ts":
          'import { readFileSync } from "node:fs";\nexport const other = readFileSync("scripts/scope-files/one.json");\n',
      },
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "scripts/scopes.ts reads scripts/scope-files/one.json",
    );
    expect(errors[0]).toContain(
      "scripts/other.ts reads scripts/scope-files/one.json",
    );
  });

  test("a root module's text operands and bare dots name no directory", async () => {
    expect(
      await rootModuleErrors(
        'import { readdirSync } from "node:fs";\nexport const scopes = readdirSync(process.cwd()).filter((name) => !name.startsWith("scripts/scope-files") && name !== "." && name !== "..").join(".");\n',
      ),
    ).toEqual([]);
    // A replacement becomes part of the path the module opens.
    expect(
      (
        await rootModuleErrors(
          'import { readFileSync } from "node:fs";\nexport const scopes = readFileSync("%s".replace("%s", "scripts/scope-files/one.json"));\n',
        )
      ).join("\n"),
    ).toContain("(scripts/scope-files/one.json)");
    // The path module's join builds a path, under any name it is bound to.
    for (const module of [
      'import { readdirSync } from "node:fs";\nimport path from "node:path";\nexport const scopes = readdirSync(path.join(process.cwd(), "scripts/scope-files"));\n',
      'import { readdirSync } from "node:fs";\nimport nodePath from "node:path";\nexport const scopes = readdirSync(nodePath.posix.join(process.cwd(), "scripts/scope-files"));\n',
      'import { readdirSync } from "node:fs";\nimport { posix as paths } from "node:path";\nexport const scopes = readdirSync(paths.join(process.cwd(), "scripts/scope-files"));\n',
      'import { readdirSync } from "node:fs";\nconst { posix: paths } = require("node:path");\nexport const scopes = readdirSync(paths.join(process.cwd(), "scripts/scope-files"));\n',
      'import { readdirSync } from "node:fs";\nimport paths = require("node:path");\nexport const scopes = readdirSync(paths.join(process.cwd(), "scripts/scope-files"));\n',
      'import { readdirSync } from "node:fs";\nconst paths = await import("node:path");\nexport const scopes = readdirSync(paths.join(process.cwd(), "scripts/scope-files"));\n',
    ]) {
      expect((await rootModuleErrors(module)).join("\n"), module).toContain(
        "(scripts/scope-files)",
      );
    }
  });
});

describe("test scope filters", () => {
  const testInputs = new Map([
    ["@stll/alpha", ["apps/**", "lint.config.ts"]],
    ["@stll/beta", ["lint.config.ts"]],
  ]);

  test("adds every package whose declared inputs cover a changed file", () => {
    expect(
      scopeFilters({
        affected: ["@stll/beta"],
        base: "origin/main",
        changed: ["apps/beta/src/route.ts"],
        testInputs,
      }),
    ).toEqual([
      "--filter=...[origin/main...HEAD]",
      "--filter=@stll/alpha",
      "--filter=@stll/beta",
    ]);
  });

  test("keeps the git range alone when no declared input matches", () => {
    expect(
      scopeFilters({
        affected: [],
        base: "origin/main",
        changed: ["README.md"],
        testInputs,
      }),
    ).toEqual(["--filter=...[origin/main...HEAD]"]);
  });
});

import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { listApiTestPaths } from "../apps/api/scripts/api-test-plan";
import { SNAPSHOT_BUILDER_PATH } from "../apps/api/scripts/test-db-snapshot-inputs";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { parseSource, walk } from "../packages/scripts/src/syntax-tree";
import {
  analyzeModule,
  API_ALL_RULES,
  API_INPUT_READERS,
  API_SECURITY_BOUNDARY_RULES,
  API_SHARD_SECONDS,
  API_TEST_RUNNER_ENTRYPOINTS,
  buildImportGraph,
  readSnapshotInputs,
  selectApiTestImpact,
  SNAPSHOT_MODULES,
} from "./api-test-impact";
import { API_TEST_SHARD_IDS } from "./api-test-shard-plan";
import { workflowJobSteps } from "./workflow-steps";

const withRepository = (
  run: (root: string, write: (file: string, text: string) => void) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "api-impact-"));
  const write = (file: string, text: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  try {
    write(
      "turbo.json",
      JSON.stringify({
        tasks: { "@stll/api#test": { inputs: ["$TURBO_DEFAULT$"] } },
      }),
    );
    write("apps/api/package.json", JSON.stringify({ name: "@stll/api" }));
    write("apps/web/x.tsx", "export const x = true;");
    write("apps/landing/y.astro", "<main />");
    write("apps/api/src/tests/setup-env.ts", 'import "./preload-helper";');
    write("apps/api/src/tests/preload-helper.ts", "export const setup = true;");
    write(
      "apps/api/src/handler.ts",
      'export { value } from "@stll/example/feature";',
    );
    write("apps/api/src/handler.test.ts", 'import "./handler";');
    write("apps/api/src/unrelated.test.ts", "export const test = true;");
    write(
      "packages/example/package.json",
      JSON.stringify({
        name: "@stll/example",
        exports: { "./*": { import: "./src/*.ts" } },
      }),
    );
    write("packages/example/src/feature.ts", "export const value = true;");
    run(root, write);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("runtime imports select a handler test, a changed test itself and workspace package importers", () => {
  withRepository((root) => {
    for (const changed of [
      "apps/api/src/handler.ts",
      "apps/api/src/handler.test.ts",
      "packages/example/src/feature.ts",
    ]) {
      expect(
        selectApiTestImpact({ root, changed: [changed] }),
        changed,
      ).toEqual({
        mode: "selected",
        files: ["src/handler.test.ts"],
        shards: 1,
      });
    }
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/src/screen.tsx"] }),
    ).toEqual({
      mode: "none",
      files: [],
      shards: 0,
    });
    expect(selectApiTestImpact({ root, changed: [] }).mode).toBe("none");
  });
});

test("direct graph traversal stops at the runtime helper while test selection keeps following imports", () => {
  withRepository((root, write) => {
    const start = "apps/api/src/start.ts";
    const handler = "apps/api/src/handler.ts";
    write(start, 'import type { Shape } from "./types"; import "./handler";');
    write("apps/api/src/types.ts", "export type Shape = string;");
    const direct = buildImportGraph(root, [start], "direct");
    expect(direct.dependencies(start)).toEqual([handler]);
    expect(direct.dependencies(handler)).toEqual([]);
    expect(buildImportGraph(root, [start]).dependencies(handler)).toEqual([
      "packages/example/src/feature.ts",
    ]);
  });
});

test("import graph roots with and without a trailing separator are equivalent", () => {
  withRepository((root) => {
    const starts = ["apps/api/src/handler.test.ts"];
    const plain = buildImportGraph(root, starts);
    const trailing = buildImportGraph(`${root}${path.sep}`, starts);
    expect([...trailing.closure(starts[0] ?? "")].toSorted()).toEqual(
      [...plain.closure(starts[0] ?? "")].toSorted(),
    );
    for (const file of plain.closure(starts[0] ?? "")) {
      expect(trailing.dependencies(file), file).toEqual(
        plain.dependencies(file),
      );
    }
  });
});

const ruleCases = {
  manifest: "packages/example/package.json",
  lockfile: "bun.lock",
  typescript: "packages/example/tsconfig.build.json",
  bun: "apps/api/bunfig.toml",
  npm: ".npmrc",
  turbo: "turbo.json",
  patches: "patches/example.patch",
  github: ".github/workflows/ci.yml",
  migrations: "apps/api/drizzle/next/migration.sql",
  database: "apps/api/src/db/schema/table.ts",
  runner: "apps/api/scripts/run-tests.ts",
  models: "scripts/run-tear.ts",
  selector: "scripts/api-test-impact.ts",
  environment: "apps/api/.env.example",
  postgres: "docker/postgres/init.sql",
  data: "packages/example/fixtures/example.html",
} satisfies Record<keyof typeof API_ALL_RULES, string>;

test("every full-suite rule widens a readable graph", () => {
  expect(Object.keys(ruleCases).toSorted()).toEqual(
    Object.keys(API_ALL_RULES).toSorted(),
  );
  withRepository((root, write) => {
    expect(selectApiTestImpact({ root, changed: [] }).mode).toBe("none");
    for (const name of Object.keys(API_ALL_RULES)) {
      const rule = Reflect.get(API_ALL_RULES, name);
      const file: string = Reflect.get(ruleCases, name);
      expect(rule.test(file), name).toBe(true);
      if (file.endsWith(".ts")) {
        write(file, "export const value = true;");
      }
      expect(selectApiTestImpact({ root, changed: [file] }), name).toEqual({
        mode: "all",
        files: [],
        shards: API_TEST_SHARD_IDS.length,
      });
    }
    for (const file of [
      "apps/api/src/fixtures/data.json",
      "apps/api/rules.yar",
      "scripts/test-scope.ts",
      "scripts/test-shards.ts",
      "scripts/ci-api-test-plan.ts",
      "packages/scripts/src/test-shard-planning.ts",
    ]) {
      if (file.endsWith(".ts")) {
        write(file, "export const value = true;");
      }
      expect(selectApiTestImpact({ root, changed: [file] }).mode, file).toBe(
        "all",
      );
    }
  });
});

test("only GitHub readers used to execute API tests widen the suite", () => {
  const githubRule = API_ALL_RULES.github;
  for (const file of [
    ".github/workflows/ci.yml",
    ".github/actions/ci-install/action.yml",
    ".github/actions/ci-install/install.ts",
    ".github/actions/docker-login/action.yml",
  ]) {
    expect(githubRule.test(file), file).toBe(true);
  }
  for (const file of [
    ".github/workflows/pr-lint.yml",
    ".github/ci-event-policy.json",
    ".github/ci-checks/ci-checks-policy.yml",
    ".github/CODEOWNERS",
    ".github/ISSUE_TEMPLATE/bug.yml",
  ]) {
    expect(githubRule.test(file), file).toBe(false);
  }
});

// A planner that starts before its inputs exist still answers: without the
// durations every file weighs the same, without the generated sources every
// test that reaches one is selected. Only the order of the steps shows it.
test("the plan prepares what the API test planners read before they run", () => {
  const root = path.resolve(import.meta.dir, "..");
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf-8"),
  );
  const steps = workflowJobSteps(workflow, "ci-plan");
  const scripts = steps.map((step) =>
    Array.from(
      String(step["run"]).matchAll(/\bbun (?<script>scripts\/[\w-]+\.ts)/gu),
      (match) => match.groups?.["script"] ?? "",
    ),
  );
  const graph = buildImportGraph(root, [...new Set(scripts.flat())]);
  const installed = steps.findIndex((step) => step["id"] === "api-test-deps");
  const planners = steps.flatMap((step, index) =>
    index > installed &&
    String(step["if"]).includes("steps.api-test-deps.outcome") &&
    scripts[index]?.some((script) =>
      graph.closure(script).has("scripts/api-test-impact.ts"),
    )
      ? [{ index, name: String(step["name"]) }]
      : [],
  );
  const names = planners.map(({ name }) => name);
  expect(names).toContain("Select affected API test files");
  expect(names).toContain("Select affected Postgres test files");
  const first = Math.min(...planners.map(({ index }) => index));
  const at = (id: string) => {
    const index = steps.findIndex((step) => step["id"] === id);
    expect(index, id).toBeGreaterThan(-1);
    return index;
  };
  expect(at("api-runtime-sources")).toBeLessThan(first);
  expect(at("api-test-duration-cache")).toBeLessThan(at("api-test-durations"));
  expect(at("api-test-durations")).toBeLessThan(first);
  expect(steps[at("api-test-durations")]?.["run"]).toContain(
    'echo "API_TEST_DURATIONS_FILE=$RUNNER_TEMP/api-test-durations.json" >> "$GITHUB_ENV"',
  );
});

test("every local action used by API-running jobs is an API suite reader", () => {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/ci.yml", import.meta.url),
      "utf-8",
    ),
  );
  const localActions = ["ci-tests", "postgres-service-suites"]
    .flatMap((job) => workflowJobSteps(workflow, job))
    .map((step) => step["uses"])
    .filter(
      (uses): uses is string =>
        typeof uses === "string" &&
        (uses.startsWith("./.github/actions/") ||
          uses.startsWith("$/.github/actions/")),
    )
    .map((uses) => uses.replace(/^(?:\$|\.)\//u, ""));

  expect(localActions.length).toBeGreaterThan(0);
  expect(
    localActions.filter((action) => !API_ALL_RULES.github.test(action)),
  ).toEqual([]);
});

test("preload dependencies always widen, while erased type imports do not select runtime tests", () => {
  withRepository((root, write) => {
    expect(
      selectApiTestImpact({
        root,
        changed: ["apps/api/src/tests/preload-helper.ts"],
      }).mode,
    ).toBe("all");
    write("apps/api/src/erased.ts", "export type Shape = string;");
    write(
      "apps/api/src/type.test.ts",
      'import type { Shape } from "./erased"; const value: Shape = "ok";',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/api/src/erased.ts"] }).mode,
    ).toBe("none");
  });
});

test("readers widen another app only when their paths can reach it", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/web-reader.ts",
      'import { readFileSync } from "node:fs"; export const data = readFileSync("apps/web/x.tsx");',
    );
    write("apps/api/src/web-reader.test.ts", 'import "./web-reader";');
    write(
      "apps/api/src/root-reader.ts",
      'import { readdirSync } from "node:fs"; export const files = readdirSync(process.cwd());',
    );
    write("apps/api/src/root-reader.test.ts", 'import "./root-reader";');
    write(
      "apps/api/src/api-reader.ts",
      'import { readFileSync } from "node:fs"; export const data = readFileSync("apps/api/rules.yar");',
    );
    write("apps/api/src/api-reader.test.ts", 'import "./api-reader";');
    write("apps/api/src/z.ts", "export const z = true;");
    write("packages/p/q.ts", "export const q = true;");
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual(["src/root-reader.test.ts", "src/web-reader.test.ts"]);
    expect(
      selectApiTestImpact({ root, changed: ["apps/landing/y.astro"] }).files,
    ).toEqual(["src/root-reader.test.ts"]);
    for (const changed of ["apps/api/src/z.ts", "packages/p/q.ts"]) {
      expect(selectApiTestImpact({ root, changed: [changed] }).files).toEqual([
        "src/api-reader.test.ts",
        "src/root-reader.test.ts",
        "src/web-reader.test.ts",
      ]);
    }
  });
});

test("another app is selected from text anywhere in a reader closure", () => {
  withRepository((root, write) => {
    write("apps/api/src/path.ts", 'export const target = "apps/web/x.tsx";');
    write(
      "apps/api/src/computed-reader.ts",
      'import { readFileSync } from "node:fs"; export const read = (target: string) => readFileSync(target);',
    );
    write(
      "apps/api/src/computed-reader.test.ts",
      'import "./path"; import "./computed-reader";',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual(["src/computed-reader.test.ts"]);
  });
});

test("a root helper in another module and segment-built app paths reach another app", () => {
  withRepository((root, write) => {
    write("apps/api/src/root.ts", "export const root = process.cwd();");
    write(
      "apps/api/src/root-joined-reader.ts",
      'import path from "node:path"; import { readFileSync } from "node:fs"; import { root } from "./root"; export const read = () => readFileSync(path.join(root, "x.tsx"));',
    );
    write(
      "apps/api/src/root-joined-reader.test.ts",
      'import "./root-joined-reader";',
    );
    write(
      "apps/api/src/segment-reader.test.ts",
      'import path from "node:path"; import { readFileSync } from "node:fs"; readFileSync(path.join("apps", "web", "x.tsx"));',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual(["src/root-joined-reader.test.ts", "src/segment-reader.test.ts"]);
  });
});

test("a helper that runs a process in another app reaches that app", () => {
  withRepository((root, write) => {
    const helpers = {
      "bun-spawn":
        'import path from "node:path"; export const run = () => Bun.spawn([process.execPath, "fixture.tsx"], { cwd: path.resolve(import.meta.dir, "../../../../web") });',
      "child-process":
        'import { spawnSync } from "node:child_process"; export const run = () => spawnSync(process.execPath, ["fixture.ts"], { cwd: "apps/web" });',
      shell:
        'import { $ } from "bun"; export const run = () => $`bun fixture.ts`.cwd("apps/web");',
    };
    for (const [name, source] of Object.entries(helpers)) {
      write(`apps/api/src/tests/helpers/${name}.ts`, source);
      write(
        `apps/api/src/${name}.test.ts`,
        `import { run } from "./tests/helpers/${name}"; run();`,
      );
    }
    write(
      "apps/api/src/tests/helpers/mobile-spawn.ts",
      'import path from "node:path"; export const run = () => Bun.spawn([process.execPath, "fixture.ts"], { cwd: path.resolve(import.meta.dir, "../../../../mobile") });',
    );
    write(
      "apps/api/src/mobile-spawn.test.ts",
      'import { run } from "./tests/helpers/mobile-spawn"; run();',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual([
      "src/bun-spawn.test.ts",
      "src/child-process.test.ts",
      "src/shell.test.ts",
    ]);
    // A declared input under the app is reached through the process too, so
    // it selects instead of widening.
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/api#test": {
            inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/apps/mobile/**"],
          },
        },
      }),
    );
    write("apps/mobile/fixture.ts", "export const fixture = true;");
    expect(
      selectApiTestImpact({ root, changed: ["apps/mobile/fixture.ts"] }),
    ).toMatchObject({ mode: "selected", files: ["src/mobile-spawn.test.ts"] });
  });
});

test("a root path built by a caller and handed to a reader it imports reaches another app", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/read-text.ts",
      'import { readFileSync } from "node:fs"; export const readText = (target: string) => readFileSync(target, "utf-8");',
    );
    write(
      "apps/api/src/root-caller.ts",
      'import path from "node:path"; import { readText } from "./read-text"; export const text = () => readText(path.join(process.cwd(), "x.tsx"));',
    );
    write("apps/api/src/root-caller.test.ts", 'import "./root-caller";');
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual(["src/root-caller.test.ts"]);
  });
});

test("an import of another app that cannot be resolved reaches every app", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/web-import.test.ts",
      'import { missing } from "../../web/missing"; export const value = missing;',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual(["src/web-import.test.ts"]);
  });
});

test("a quoted app directory reaches that app", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/web-dir-scanner.test.ts",
      'import { readdirSync } from "node:fs"; readdirSync("apps/web");',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual(["src/web-dir-scanner.test.ts"]);
  });
});

test("caller-only readers do not reach another app", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/computed-reader.test.ts",
      'import { readFileSync } from "node:fs"; export const read = (target: string) => readFileSync(target);',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).mode,
    ).toBe("none");
  });
});

test("wildcard globs, repository climbs and analysis failures reach another app", () => {
  withRepository((root, write) => {
    const cases = {
      star: 'new Bun.Glob("apps/*/src/**/*.ts").scanSync();',
      brace: 'new Bun.Glob("apps/{web,api}/src/**/*.ts").scanSync();',
      starstar: 'new Bun.Glob("apps/**").scanSync();',
      starsuffix: 'new Bun.Glob("apps/web*/src/**/*.ts").scanSync();',
      slashclimb:
        'import path from "node:path"; import { readFileSync } from "node:fs"; readFileSync(path.join(import.meta.dir, "../", "../", "web", "x.tsx"));',
      template:
        // The fixture source holds a template literal; `$` and `{` are joined
        // so this file's own string is not mistaken for one.
        'import { readdirSync } from "node:fs"; const name = process.argv[2]; readdirSync(`apps/' +
        "$" +
        "{name}/src`);",
      nested:
        'import path from "node:path"; import { readFileSync } from "node:fs"; readFileSync(path.join(path.dirname(import.meta.path), "sub", "..", "..", "..", "web", "x.tsx"));',
      appsdir: 'import { readdirSync } from "node:fs"; readdirSync("apps/");',
      root: 'import path from "node:path"; import { readFileSync } from "node:fs"; readFileSync(path.join(import.meta.dir, "..", "..", ".."));',
      failed:
        'import "./missing"; import { readFileSync } from "node:fs"; readFileSync(target);',
    };
    for (const [name, source] of Object.entries(cases)) {
      write(`apps/api/src/${name}.test.ts`, source);
    }
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).files,
    ).toEqual([
      "src/appsdir.test.ts",
      "src/brace.test.ts",
      "src/failed.test.ts",
      "src/nested.test.ts",
      "src/root.test.ts",
      "src/slashclimb.test.ts",
      "src/star.test.ts",
      "src/starstar.test.ts",
      "src/starsuffix.test.ts",
      "src/template.test.ts",
    ]);
  });
});

test("relative import specifiers alone do not reach every app", () => {
  withRepository((root, write) => {
    write("lib/x.ts", "export const x = true;");
    write(
      "apps/api/src/import-reader.test.ts",
      'import "../../../lib/x"; import { readFileSync } from "node:fs"; readFileSync(target);',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/x.tsx"] }).mode,
    ).toBe("none");
  });
});

test("parse errors, unresolved changed imports, deleted modules and selector exceptions fail closed", () => {
  withRepository((root, write) => {
    for (const text of ["export const = ;", 'import "./missing";']) {
      write("apps/api/src/handler.ts", text);
      expect(
        selectApiTestImpact({ root, changed: ["apps/api/src/handler.ts"] })
          .mode,
      ).toBe("all");
    }
    expect(
      selectApiTestImpact({ root, changed: ["apps/api/src/deleted.ts"] }).mode,
    ).toBe("all");
    expect(
      selectApiTestImpact({ root, changed: ["apps/api/src/handler.test.ts"] })
        .mode,
    ).toBe("selected");
  });
  expect(
    selectApiTestImpact({
      root: "/missing-repository",
      changed: ["apps/api/src/handler.ts"],
    }).mode,
  ).toBe("all");
});

test("an executable script with a shebang keeps a failure-strict plan selective", () => {
  withRepository((root, write) => {
    write(
      "apps/api/scripts/tool.ts",
      '#!/usr/bin/env bun\nimport { value } from "../src/handler";\nexport const tool = value;',
    );
    write("apps/api/scripts/tool.test.ts", 'import "./tool";');
    const plan = selectApiTestImpact({
      root,
      changed: ["apps/api/src/handler.ts"],
      graphFailurePolicy: "all",
    });
    expect(plan.mode).toBe("selected");
    expect(plan.files.toSorted()).toEqual([
      "scripts/tool.test.ts",
      "src/handler.test.ts",
    ]);
  });
});

test("prose about globs or directory reads does not make a module a scanner", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/handler.ts",
      '/** Glob matching every index; never readdir here. */\n// import(name) in prose\nexport const value = "ok";',
    );
    const plan = selectApiTestImpact({
      root,
      changed: ["packages/example/src/feature.ts"],
    });
    expect(plan.mode).toBe("none");
    write(
      "apps/api/src/handler.ts",
      'export const files = [...new Bun.Glob("*.json").scanSync()];',
    );
    expect(
      selectApiTestImpact({
        root,
        changed: ["packages/example/src/feature.ts"],
      }).files,
    ).toEqual(["src/handler.test.ts"]);
  });
});

test("every tracked API and workspace module is scannable by the import graph", () => {
  const listed = trackedPaths(path.resolve(import.meta.dir, ".."), {
    pathspecs: ["apps/api", "packages"],
  });
  expect(listed).toContain("apps/api/package.json");
  const modules = listed.filter(
    (file) => /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) && !file.endsWith(".d.ts"),
  );
  expect(modules.length).toBeGreaterThan(1000);
  const unscannable = modules.filter((file) => {
    try {
      analyzeModule(
        file,
        readFileSync(path.resolve(import.meta.dir, "..", file), "utf-8"),
      );
      return false;
    } catch {
      return true;
    }
  });
  expect(unscannable).toEqual([]);
}, 30_000);

test("computed loader calls are found through comments and escapes, literal ones are not", () => {
  const computed = (source: string) =>
    analyzeModule("module.ts", source).computedImports;
  expect(computed('export const load = () => import("./literal");')).toBe(
    false,
  );
  expect(computed('const loaded = require("./literal");')).toBe(false);
  expect(computed('import { value } from "./static";')).toBe(false);
  expect(computed("const load = (name) => import(name);")).toBe(true);
  expect(computed("const load = (name) => import /* x */ (name);")).toBe(true);
  expect(computed("const load = (name) => require // x\n(name);")).toBe(true);
  expect(computed("const load = (name) => \\u0072equire(name);")).toBe(true);
});

test("loaders scanImports cannot read are computed imports, a spelled-out template is not", () => {
  const computed = (source: readonly string[]) =>
    analyzeModule("module.ts", source.join("\n")).computedImports;
  const fromModule = 'import { createRequire } from "node:module";';
  expect(computed(["export const load = () => import(`./literal`);"])).toBe(
    false,
  );
  expect(
    computed([
      fromModule,
      "const require = createRequire(import.meta.url);",
      'export const entry = require.resolve("pkg/package.json");',
      'export const loaded = require("./literal");',
    ]),
  ).toBe(false);
  expect(
    computed([
      fromModule,
      'export const entry = createRequire(import.meta.url).resolve("pkg");',
    ]),
  ).toBe(false);
  expect(computed(['export const cjs = typeof require !== "undefined";'])).toBe(
    false,
  );
  for (const loader of [
    [
      fromModule,
      "export const load = (name) => createRequire(import.meta.url)(name);",
    ],
    [
      fromModule,
      "const load = createRequire(base);",
      "export const loaded = load(name);",
    ],
    [
      fromModule,
      "const load = createRequire(base);",
      "export const loaders = [load];",
    ],
    // A relative name resolved from another module's directory.
    [fromModule, 'export const load = () => createRequire(base)("./literal");'],
    ["export const load = (name) => import.meta.require(name);"],
    ["const load = require;", "export const loaded = load(name);"],
    ["export const load = (name) => module.require(name);"],
    ["const { require: load } = module;"],
    ["export const loaders = { require };"],
    // A subpath import resolved from another package's map.
    [fromModule, 'export const load = () => createRequire(base)("#leaf");'],
    // Bound to `require`, scanImports would resolve these calls from here.
    [
      fromModule,
      "const require = createRequire(base);",
      'export const loaded = require("./leaf");',
    ],
    [
      'import { createRequire as make } from "node:module";',
      "export const load = (name) => make(base)(name);",
    ],
    // The factory read off a value the module does not name, or taken out.
    ['export const x = require("node:module").createRequire(base)("./x");'],
    ["const { createRequire: make } = mod;"],
  ]) {
    expect(computed(loader)).toBe(true);
  }
  expect(
    computed([
      'export const where = import.meta.require.resolve("./leaf");',
      "export const value = reference.createRequire(cell);",
      "class Holder { createRequire() {} }",
      "export const shape = { createRequire: 1 };",
    ]),
  ).toBe(false);
});

test("a loader scanImports cannot read loads the module it spells out as an import", () => {
  const loads = (source: readonly string[]) => {
    const { computedImports, imports } = analyzeModule(
      "module.ts",
      source.join("\n"),
    );
    return { computedImports, paths: imports.map(({ path: each }) => each) };
  };
  const fromModule = 'import { createRequire } from "node:module";';
  expect(
    loads([
      fromModule,
      'export const load = () => createRequire(import.meta.url)("./literal");',
    ]),
  ).toEqual({ computedImports: false, paths: ["node:module", "./literal"] });
  // A package name resolves alike from any directory.
  expect(
    loads([
      fromModule,
      'export const load = () => createRequire(require.resolve("react-dom"))("scheduler");',
    ]),
  ).toEqual({ computedImports: false, paths: ["node:module", "scheduler"] });
  expect(
    loads([
      'export const crypto = import.meta.require("node:crypto");',
      'export const local = import.meta["require"]("./literal");',
      'export const other = module.require("./other");',
    ]),
  ).toEqual({
    computedImports: false,
    paths: ["node:crypto", "./literal", "./other"],
  });
  // A loader bound to a name: each call's spelled-out package is an edge.
  expect(
    loads([
      fromModule,
      'const fromPackage = createRequire(path.join(root, "package.json"));',
      'export const entry = fromPackage.resolve("pkg/package.json");',
      'export const react = fromPackage("react");',
    ]),
  ).toEqual({ computedImports: false, paths: ["node:module", "react"] });
  // Another object's `require` is its own method.
  expect(loads(["export const expected = reference.require(cell);"])).toEqual({
    computedImports: false,
    paths: [],
  });
  expect(
    loads(["export const leaf = import.meta[`require`]('./leaf');"]),
  ).toEqual({ computedImports: false, paths: ["./leaf"] });
  // The factory under another name, or through the module's namespace.
  expect(
    loads([
      'import { createRequire as make } from "node:module";',
      'export const leaf = make(import.meta.url)("./leaf");',
    ]),
  ).toEqual({ computedImports: false, paths: ["node:module", "./leaf"] });
  expect(
    loads([
      'import * as nodeModule from "node:module";',
      'export const leaf = nodeModule.createRequire(import.meta.url)("./leaf");',
    ]),
  ).toEqual({ computedImports: false, paths: ["node:module", "./leaf"] });
  // A computed load before a spelled-out one keeps the spelled-out edge.
  expect(
    loads([
      "const fallback = require;",
      'export const leaf = import.meta.require("./leaf");',
    ]),
  ).toEqual({ computedImports: true, paths: ["./leaf"] });
});

test("duration budgeting uses selected work only and never creates an empty shard", () => {
  withRepository((root, write) => {
    const durationPath = path.join(root, "duration-cache.json");
    for (const seconds of [
      0,
      API_SHARD_SECONDS,
      API_SHARD_SECONDS + 1,
      API_SHARD_SECONDS * 10,
    ]) {
      write("apps/api/src/second.test.ts", 'import "./handler";');
      write(
        "duration-cache.json",
        JSON.stringify({
          "src/handler.test.ts": { seconds, source: "measured" },
          "src/second.test.ts": { seconds: 0, source: "measured" },
          "src/unrelated.test.ts": { seconds: 10_000, source: "measured" },
        }),
      );
      expect(
        selectApiTestImpact({
          root,
          changed: ["apps/api/src/handler.ts"],
          durationPath,
        }).shards,
      ).toBe(seconds > API_SHARD_SECONDS ? 2 : 1);
    }
    for (let index = 0; index < API_TEST_SHARD_IDS.length; index++) {
      write(`apps/api/src/new-${index}.test.ts`, 'import "./handler";');
    }
    expect(
      selectApiTestImpact({
        root,
        changed: ["apps/api/src/handler.ts"],
        durationPath,
      }).shards,
    ).toBe(API_TEST_SHARD_IDS.length);
    write(
      "duration-cache.json",
      JSON.stringify({
        "src/handler.test.ts": { seconds: -1, source: "measured" },
      }),
    );
    expect(
      selectApiTestImpact({
        root,
        changed: ["apps/api/src/handler.ts"],
        durationPath: path.join(root, "duration-cache.json"),
      }).mode,
    ).toBe("selected");
  });
});

// The slowest files of one selection, with the seconds main recorded for them.
const RECORDED_SECONDS = {
  "src/answer-again-refusals.test.ts": 79,
  "src/answer-again.test.ts": 142,
  "src/browse-web-conversation.test.ts": 115,
  "src/desktop-wall.test.ts": 89,
  "src/document-edit-tools.test.ts": 85,
  "src/live-reload-parity-0.test.ts": 85,
  "src/live-reload-parity-1.test.ts": 142,
  "src/live-reload-parity-4.test.ts": 172,
  "src/live-reload-parity-properties.test.ts": 280,
  "src/new-chat-local-run.test.ts": 97,
  "src/provider-request-cache.test.ts": 155,
  "src/provider-request-schemas-0.test.ts": 199,
  "src/provider-request-schemas-1.test.ts": 192,
  "src/provider-request-schemas-2.test.ts": 125,
  "src/provider-wire-transcripts.test.ts": 146,
  "src/saved-state-compat-0.test.ts": 123,
  "src/saved-state-compat-3.test.ts": 107,
  "src/saved-state-compat-4.test.ts": 130,
  "src/send-message-refused-settings.test.ts": 123,
  "src/stored-parts-send-mode.test.ts": 132,
};

test("recorded seconds size the shards, and a selection without any is spread widest", () => {
  withRepository((root, write) => {
    for (const file of Object.keys(RECORDED_SECONDS)) {
      write(`apps/api/${file}`, 'import "./handler";');
    }
    write(
      "durations.json",
      JSON.stringify(
        Object.fromEntries(
          Object.entries({
            ...RECORDED_SECONDS,
            "src/handler.test.ts": 1,
          }).map(([file, seconds]) => [file, { seconds, source: "measured" }]),
        ),
      ),
    );
    const shards = (durations: string) =>
      selectApiTestImpact({
        root,
        changed: ["apps/api/src/handler.ts"],
        durationPath: durations && path.join(root, durations),
      }).shards;
    // 2719 seconds.
    expect(shards("durations.json")).toBe(3);
    for (const unmeasured of ["", "missing.json"]) {
      expect(shards(unmeasured)).toBe(12);
    }
  });
});

test("a source of a generated module selects the tests that reach that module", () => {
  withRepository((root, write) => {
    // The generated file names no import of the package it is built from.
    write(
      "apps/api/src/mcp/generated/capability-dispatch.ts",
      "export const dispatch = {};",
    );
    write(
      "apps/api/src/run.ts",
      'export { dispatch } from "./mcp/generated/capability-dispatch";',
    );
    write("apps/api/src/run.test.ts", 'import "./run";');
    write("packages/example/src/schema.ts", "export const schema = 1;");
    write("packages/example/src/schema.test.ts", 'import "./schema";');
    const select = (changed: string) =>
      selectApiTestImpact({ root, changed: [changed] });
    expect(select("packages/example/src/schema.ts")).toMatchObject({
      mode: "selected",
      files: ["src/run.test.ts"],
    });
    expect(select("packages/example/src/schema.test.ts").mode).toBe("none");
  });
});

test("computed template imports and require calls retain their test importers", () => {
  withRepository((root, write) => {
    write(
      "apps/api/src/loader.ts",
      `export const load = (name: string) => import(\`./\${name}.ts\`);`,
    );
    write("apps/api/src/loader.test.ts", 'import "./loader";');
    write(
      "apps/api/src/require.test.ts",
      'const file = "./handler"; require(file);',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/src/screen.tsx"] }).mode,
    ).toBe("none");
  });
});

// timeout: Two walks over the real repository graph; the limit only catches a hang.
// Their cost grows with the graph, the number of tests and the runner's load,
// so it is not a performance budget.
// Measured p95 is 18.6 s and loaded runners have taken over 40 s; this test
// must build the complete repository import graph.
test("the repository graph reaches real handler tests and workspace consumers", () => {
  const listed = trackedPaths(path.resolve(import.meta.dir, ".."), {
    pathspecs: ["apps/api"],
  });
  expect(listed).toContain("apps/api/package.json");
  const apiTestCount = listed.filter((file) =>
    /\.test\.[cm]?[jt]sx?$/u.test(file),
  ).length;
  expect(apiTestCount).toBeGreaterThan(100);
  const handler = selectApiTestImpact({
    changed: ["apps/api/src/handlers/case-law/provisions/response.ts"],
  });
  expect(handler.mode).toBe("selected");
  expect(handler.files).toContain(
    "src/handlers/case-law/provisions/response.test.ts",
  );
  const pkg = selectApiTestImpact({
    changed: ["packages/collation/src/index.ts"],
  });
  expect(pkg.mode).toBe("selected");
  expect(pkg.files).toContain("src/handlers/api-keys/list.db.test.ts");
  // A selector that returns every test must not pass as "selected".
  expect(handler.files.length).toBeLessThan(apiTestCount);
  expect(pkg.files.length).toBeLessThan(apiTestCount);
}, 120_000);

// timeout: Two walks over the real repository graph, like the test above; the
// limit only catches a hang. A loaded nightly runner took 33 s.
test("a real web change selects only tests with a web-reaching reader", () => {
  const repositoryRoot = path.resolve(import.meta.dir, "..");
  const selection = selectApiTestImpact({
    changed: ["apps/web/src/components/globe.tsx"],
  });
  expect(selection.mode).toBe("selected");
  // A share of the suite, not a count: the suite grows, and CI's tree also
  // holds generated modules. Before this rule a web change selected about
  // 41% of the API tests; a quarter is a generous ceiling over today's 14%.
  const suite = listApiTestPaths(path.join(repositoryRoot, "apps/api"));
  expect(selection.files.length).toBeLessThan(suite.length / 4);

  const tests = selection.files.map((file) => `apps/api/${file}`);
  const graph = buildImportGraph(repositoryRoot, tests);
  for (const testPath of tests) {
    expect(
      [...graph.closure(testPath)].some((file) => {
        const reach = graph.reaches.get(file);
        return (
          graph.failed.has(file) ||
          reach === "all" ||
          reach?.has("web") === true
        );
      }),
      testPath,
    ).toBe(true);
  }
}, 120_000);

test("selection is a deterministic union through cycles, duplicates and reordered changes", () => {
  withRepository((root, write) => {
    write(
      "packages/example/src/feature.ts",
      'import "./cycle"; export const value = true;',
    );
    write("packages/example/src/cycle.ts", 'import "./feature";');
    const paths = [
      "apps/api/src/handler.ts",
      "apps/api/src/unrelated.test.ts",
      "packages/example/src/cycle.ts",
    ];
    const subsets: string[][] = [[]];
    for (const file of paths) {
      for (const subset of [...subsets]) {
        subsets.push([...subset, file]);
      }
    }
    for (const changed of subsets) {
      const result = selectApiTestImpact({ root, changed });
      const expected = [
        ...(changed.some((file) => file !== "apps/api/src/unrelated.test.ts")
          ? ["src/handler.test.ts"]
          : []),
        ...(changed.includes("apps/api/src/unrelated.test.ts")
          ? ["src/unrelated.test.ts"]
          : []),
      ];
      expect(result.files).toEqual(expected);
      expect(result.mode).toBe(expected.length === 0 ? "none" : "selected");
      expect(
        selectApiTestImpact({
          root,
          changed: [...changed.toReversed(), ...changed],
        }),
      ).toEqual(result);
    }
  });
});

test("workspace fallback honors conditional export declaration order", () => {
  withRepository((root, write) => {
    write("packages/example/src/alternate.ts", "export const value = false;");
    write(
      "packages/example/package.json",
      JSON.stringify({
        name: "@stll/example",
        exports: {
          "./feature": {
            import: "./src/feature.ts",
            bun: "./src/alternate.ts",
          },
        },
      }),
    );
    expect(
      selectApiTestImpact({
        root,
        changed: ["packages/example/src/feature.ts"],
      }).files,
    ).toEqual(["src/handler.test.ts"]);
    expect(
      selectApiTestImpact({
        root,
        changed: ["packages/example/src/alternate.ts"],
      }).mode,
    ).toBe("none");
  });
});

test("every declared external API test input widens a readable graph that reaches none of its files", () => {
  const repositoryRoot = path.resolve(import.meta.dir, "..");
  const turbo = v.parse(
    v.object({
      tasks: v.object({
        "@stll/api#test": v.object({ inputs: v.array(v.string()) }),
      }),
    }),
    Bun.JSONC.parse(
      readFileSync(path.join(repositoryRoot, "turbo.json"), "utf-8"),
    ),
  );
  const inputs: string[] = turbo.tasks["@stll/api#test"].inputs;
  expect(inputs.length).toBeGreaterThan(1);
  withRepository((root, write) => {
    expect(selectApiTestImpact({ root, changed: [] }).mode).toBe("none");
    write(
      "turbo.json",
      JSON.stringify({ tasks: { "@stll/api#test": { inputs } } }),
    );
    for (const input of inputs) {
      if (input === "$TURBO_DEFAULT$" || input.startsWith("!")) {
        continue;
      }
      const pattern = input.startsWith("$TURBO_ROOT$/")
        ? path.posix.normalize(input.slice("$TURBO_ROOT$/".length))
        : path.posix.join("apps/api", input);
      if (pattern === "apps/api" || pattern.startsWith("apps/api/")) {
        continue;
      }
      // An input with a declared reader selects that reader's tests instead.
      if (API_INPUT_READERS.some((entry) => entry.input === pattern)) {
        continue;
      }
      const files = [
        ...new Bun.Glob(pattern).scanSync({
          cwd: repositoryRoot,
          onlyFiles: true,
        }),
      ];
      expect(files.length, input).toBeGreaterThan(0);
      for (const file of files) {
        expect(
          selectApiTestImpact({ root, changed: [file] }).mode,
          `${input}: ${file}`,
        ).toBe("all");
      }
    }
  });
});

test("a declared input under another app selects the tests that reach the change and widens when none does", () => {
  withRepository((root, write) => {
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/api#test": {
            inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/apps/web/**"],
          },
        },
      }),
    );
    write("apps/web/reader.tsx", "export const reader = true;");
    write("apps/web/unused.tsx", "export const unused = true;");
    write(
      "apps/api/src/web-response.test.ts",
      'import { reader } from "../../web/reader"; export const ok = reader;',
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/reader.tsx"] }),
    ).toEqual({
      mode: "selected",
      files: ["src/web-response.test.ts"],
      shards: 1,
    });
    // No test imports it and nothing reads the app's files.
    for (const changed of [
      ["apps/web/unused.tsx"],
      ["apps/web/reader.tsx", "apps/web/unused.tsx"],
    ]) {
      expect(selectApiTestImpact({ root, changed }).mode, String(changed)).toBe(
        "all",
      );
    }
    // A test that reads the app's files reaches every one of them.
    write(
      "apps/api/src/web-files.ts",
      'import { readFileSync } from "node:fs"; export const data = readFileSync("apps/web/unused.tsx");',
    );
    write("apps/api/src/web-files.test.ts", 'import "./web-files";');
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/unused.tsx"] }).files,
    ).toEqual(["src/web-files.test.ts"]);
    // A parse failure in a reached app module still widens.
    write("apps/web/reader.tsx", "export const = ;");
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/reader.tsx"] }).mode,
    ).toBe("all");
    // An input that names no single app stays a root input.
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/api#test": { inputs: ["$TURBO_ROOT$/apps/**/*.tsx"] },
        },
      }),
    );
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/reader.tsx"] }).mode,
    ).toBe("all");
  });
});

test("new external Turbo inputs widen without a selector rule and invalid metadata fails closed", () => {
  withRepository((root, write) => {
    const changed = [
      "notes/new-root-input.ts",
      "shared/new-root-input.ts",
      "root-shared/new-root-input.ts",
    ];
    for (const file of changed) {
      expect(selectApiTestImpact({ root, changed: [file] }).mode).toBe("none");
    }
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/api#test": {
            inputs: [
              "$TURBO_DEFAULT$",
              "$TURBO_ROOT$/notes/**",
              "../../shared/**",
              "$TURBO_ROOT$/apps/api/../../root-shared/**",
            ],
          },
        },
      }),
    );
    for (const file of changed) {
      expect(selectApiTestImpact({ root, changed: [file] }).mode).toBe("all");
    }
    for (const metadata of [
      "invalid",
      "{}",
      '{"tasks":{"@stll/api#test":{"inputs":[42]}}}',
    ]) {
      write("turbo.json", metadata);
      expect(
        selectApiTestImpact({ root, changed: ["notes/unrelated.ts"] }).mode,
      ).toBe("all");
    }
  });
});

test("runner rule and runner import closure widen only test-runner scripts and their helpers", () => {
  withRepository((root, write) => {
    write(
      "apps/api/scripts/run-tests.ts",
      'import { plan } from "./runner-helper"; import { check } from "@stll/scripts/src/runner-check"; export const ok = plan && check;',
    );
    write("apps/api/scripts/runner-helper.ts", "export const plan = true;");
    write(
      "packages/scripts/package.json",
      JSON.stringify({
        name: "@stll/scripts",
        exports: { "./src/*": "./src/*.ts" },
      }),
    );
    write(
      "packages/scripts/src/runner-check.ts",
      'import { parse } from "./runner-check-parse"; export const check = parse;',
    );
    write(
      "packages/scripts/src/runner-check-parse.ts",
      "export const parse = 1;",
    );
    write("packages/scripts/src/unrelated.ts", "export const other = true;");
    write("apps/api/scripts/seed-example.ts", "export const seed = true;");
    write("apps/api/scripts/seed-example.test.ts", 'import "./seed-example";');
    // Transitive helpers of run-tests.ts, in the app or the shared scripts
    // package, widen to the full suite.
    for (const changed of [
      "apps/api/scripts/runner-helper.ts",
      "packages/scripts/src/runner-check.ts",
      "packages/scripts/src/runner-check-parse.ts",
    ]) {
      expect(
        selectApiTestImpact({ root, changed: [changed] }).mode,
        changed,
      ).toBe("all");
    }
    // A shared scripts module the runner does not import does not.
    expect(
      selectApiTestImpact({
        root,
        changed: ["packages/scripts/src/unrelated.ts"],
      }).mode,
    ).not.toBe("all");
    // Unrelated maintenance script and its test stay narrowly selected.
    expect(
      selectApiTestImpact({
        root,
        changed: ["apps/api/scripts/seed-example.ts"],
      }),
    ).toEqual({
      mode: "selected",
      files: ["scripts/seed-example.test.ts"],
      shards: 1,
    });
    expect(
      selectApiTestImpact({
        root,
        changed: ["apps/api/scripts/seed-example.test.ts"],
      }),
    ).toEqual({
      mode: "selected",
      files: ["scripts/seed-example.test.ts"],
      shards: 1,
    });
  });
});

const securityBoundaryCases = {
  auth: "apps/api/src/lib/auth/session-check.ts",
  authModel: "packages/auth-model/src/index.ts",
  permissions: "packages/permissions/src/grants.ts",
  handlerBoundary: "apps/api/src/lib/workspaces/authorized-workspace-ids.ts",
  mcpBoundary: "apps/api/src/mcp/server.ts",
  securitySuite: "apps/api/src/tests/security/helper.ts",
} satisfies Record<keyof typeof API_SECURITY_BOUNDARY_RULES, string>;

test("changes to auth, permissions, MCP, or tenant-boundary modules always select the full security suite", () => {
  expect(Object.keys(securityBoundaryCases).toSorted()).toEqual(
    Object.keys(API_SECURITY_BOUNDARY_RULES).toSorted(),
  );
  withRepository((root, write) => {
    write(
      "apps/api/src/tests/security/cross-tenant.test.ts",
      "export const crossTenant = true;",
    );
    write(
      "apps/api/src/tests/security/mcp-isolation.db.test.ts",
      "export const mcpIsolation = true;",
    );
    for (const name of Object.keys(API_SECURITY_BOUNDARY_RULES)) {
      const rule = Reflect.get(API_SECURITY_BOUNDARY_RULES, name);
      const file: string = Reflect.get(securityBoundaryCases, name);
      expect(rule.test(file), name).toBe(true);
      write(file, "export const boundary = true;");
      const impact = selectApiTestImpact({ root, changed: [file] });
      expect(impact.mode, name).toBe("selected");
      expect(impact.files, name).toEqual([
        "src/tests/security/cross-tenant.test.ts",
        "src/tests/security/mcp-isolation.db.test.ts",
      ]);
    }
    // An ordinary unrelated API module does not force the security suite.
    expect(
      selectApiTestImpact({ root, changed: ["apps/api/src/handler.ts"] }),
    ).toEqual({
      mode: "selected",
      files: ["src/handler.test.ts"],
      shards: 1,
    });
  });
});

test("a declared input with a known reader selects only the tests that import it", () => {
  withRepository((root, write) => {
    const entry = API_INPUT_READERS.at(0);
    if (entry === undefined) {
      expect.unreachable("a declared input reader");
    }
    const { input, reader } = entry;
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/api#test": {
            inputs: ["$TURBO_DEFAULT$", `$TURBO_ROOT$/${input}`],
          },
        },
      }),
    );
    write(reader, "export const rollouts = [];");
    write(
      "apps/api/src/rollout-reader.test.ts",
      `import "../../../${reader}";`,
    );
    const rollout = input.replace("**", "example.json");
    write(rollout, "{}");
    expect(selectApiTestImpact({ root, changed: [rollout] })).toEqual({
      mode: "selected",
      files: ["src/rollout-reader.test.ts"],
      shards: 1,
    });
    // A reader no test imports cannot be attributed, so it widens.
    write("apps/api/src/rollout-reader.test.ts", "export const none = 0;");
    expect(selectApiTestImpact({ root, changed: [rollout] }).mode).toBe("all");
    write(
      "apps/api/src/rollout-reader.test.ts",
      `import "../../../${reader}";`,
    );
    // A file under the input that also matches an input without a reader
    // still widens.
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/api#test": {
            inputs: [
              "$TURBO_DEFAULT$",
              `$TURBO_ROOT$/${input}`,
              "$TURBO_ROOT$/scripts/**",
            ],
          },
        },
      }),
    );
    expect(selectApiTestImpact({ root, changed: [rollout] }).mode).toBe("all");
  });
});

const SNAPSHOT_TEST = "src/snapshot-user.test.ts";

/** A test that opens the snapshot, and a builder with one module of its own. */
const writeSnapshotUser = (write: (file: string, text: string) => void) => {
  const [cache, ...others] = SNAPSHOT_MODULES;
  for (const file of others) {
    write(
      file,
      'import { readFileSync } from "node:fs"; export const read = (repositoryRoot: string) => readFileSync(repositoryRoot);',
    );
  }
  write(
    cache ?? "",
    others.map((file) => `import "../../../${file}";`).join("\n"),
  );
  write(`apps/api/${SNAPSHOT_TEST}`, `import "../../../${cache ?? ""}";`);
  write(
    SNAPSHOT_BUILDER_PATH,
    'import "../src/schema"; import "../../../packages/example/src/feature"; import "../../../scripts/statements";',
  );
  write("apps/api/src/schema.ts", "export const schema = 1;");
  write("scripts/statements.ts", "export const statements = 1;");
  write("scripts/other.ts", "export const other = 1;");
};

test("a change selects the tests that use the snapshot only when the snapshot is built from it", () => {
  withRepository((root, write) => {
    writeSnapshotUser(write);
    for (const changed of [
      "apps/api/src/schema.ts",
      "packages/example/src/feature.ts",
      "scripts/statements.ts",
    ]) {
      expect(readSnapshotInputs(root)?.has(changed), changed).toBe(true);
      const selection = selectApiTestImpact({ root, changed: [changed] });
      expect(selection.mode, changed).toBe("selected");
      expect(selection.files, changed).toContain(SNAPSHOT_TEST);
    }
    for (const changed of ["apps/web/src/screen.tsx", "scripts/other.ts"]) {
      expect(
        selectApiTestImpact({ root, changed: [changed] }).mode,
        changed,
      ).toBe("none");
    }
  });
});

test("a snapshot whose inputs cannot be listed may read any file", () => {
  withRepository((root, write) => {
    writeSnapshotUser(write);
    write(SNAPSHOT_BUILDER_PATH, 'import "./missing";');
    expect(readSnapshotInputs(root)).toBeUndefined();
    expect(
      selectApiTestImpact({ root, changed: ["apps/web/src/screen.tsx"] }),
    ).toEqual({ mode: "selected", files: [SNAPSHOT_TEST], shards: 1 });
  });
});

test.each([
  ["an empty list", () => []],
  [
    "a package of another checkout",
    (root: string) => [path.join(root, "bun.lock"), "/elsewhere/packages/a.ts"],
  ],
])("%s is no list of snapshot inputs", (_, list) => {
  expect(readSnapshotInputs("/checkout", list)).toBeUndefined();
});

const FILE_MODULES = /^(?:node:)?(?:fs|fs\/promises|child_process)$|^bun$/u;
const NOT_A_FILE_READ = new Set([
  "Bun.randomUUIDv7",
  "Bun.Transpiler",
  "Bun.version",
  "constants",
  "mkdirSync",
  "renameSync",
  "rmSync",
  "utimesSync",
  "writeFileSync",
]);

/**
 * Where a module may read a file or start a process that does, as the
 * top-level declaration and the name used there, once per use.
 */
const fileReads = (file: string, source: string): string[] => {
  const { program } = parseSource(file, source);
  const names = new Set(["require", "Bun"]);
  for (const node of program.body) {
    if (
      node.type === "ImportDeclaration" &&
      FILE_MODULES.test(node.source.value)
    ) {
      for (const specifier of node.specifiers) {
        names.add(specifier.local.name);
      }
    }
  }
  const uses: string[] = [];
  walk(program, (node, ancestors) => {
    if (node.type === "ImportDeclaration") {
      return "skip-children";
    }
    let used: string | undefined;
    if (node.type === "ImportExpression") {
      used = "import";
    } else if (node.type === "Identifier" && names.has(node.name)) {
      const parent = ancestors.at(-1);
      used =
        node.name === "Bun" &&
        parent?.type === "MemberExpression" &&
        parent.object === node &&
        parent.property.type === "Identifier"
          ? `Bun.${parent.property.name}`
          : node.name;
    }
    if (used !== undefined && !NOT_A_FILE_READ.has(used)) {
      const owner = ancestors.find(
        (ancestor) =>
          ancestor.type === "VariableDeclarator" ||
          ancestor.type === "FunctionDeclaration" ||
          ancestor.type === "ClassDeclaration",
      );
      const name =
        owner !== undefined && "id" in owner && owner.id?.type === "Identifier"
          ? owner.id.name
          : "module";
      uses.push(`${name}: ${used}`);
    }
    return undefined;
  });
  return uses;
};

test("file reads are found however the reader is imported", () => {
  expect(
    fileReads(
      "module.ts",
      `import * as files from "node:fs/promises";
      import { readFileSync as read, writeFileSync } from "fs";
      const one = () => { const inner = read("a"); writeFileSync("b", inner); };
      function two() { return files.readFile("a"); }
      export const three = async () => await import("node:fs");
      const four = () => [Bun.file("a"), Bun.version, Bun["file"]("a")];
      Bun.spawn(["a"]);`,
    ),
  ).toEqual([
    "one: read",
    "two: files",
    "three: import",
    "four: Bun.file",
    "four: Bun",
    "module: Bun.spawn",
  ]);
});

const readTracked = (file: string) =>
  readFileSync(path.resolve(import.meta.dir, "..", file), "utf-8");

// The selector takes no notice of what these modules read. A new read belongs
// in `snapshotInputPaths` when it is a repository file, then in this list.
test("the snapshot modules read only what the snapshot inputs list", () => {
  const reads: Record<string, string[]> = {};
  for (const file of SNAPSHOT_MODULES) {
    const source = readTracked(file);
    const { computedImports, reach } = analyzeModule(file, source);
    expect(computedImports, file).toBe(false);
    expect(reach === "all" ? [] : [...reach], file).toEqual([]);
    reads[file] = fileReads(file, source);
  }
  expect(reads).toEqual({
    "apps/api/scripts/test-db-snapshot-cache.ts": [
      "snapshotKey: realpathSync",
      "snapshotKey: readFileSync",
      "snapshotDigest: createReadStream",
      "snapshotMatchesDigest: readFileSync",
      "stale: statSync",
      "stale: readFileSync",
      "releaseLock: readFileSync",
      "prune: readdirSync",
      "prune: statSync",
      "prune: statSync",
      "prune: readdirSync",
      "prune: statSync",
      "prune: statSync",
      "prune: readdirSync",
      "prune: statSync",
      "prune: readdirSync",
      "acquireCachedSnapshot: accessSync",
      "acquireCachedSnapshot: statSync",
      "acquireCachedSnapshot: statSync",
    ],
    "apps/api/scripts/test-db-snapshot-inputs.ts": [
      "snapshotInputPaths: realpathSync",
      "snapshotInputPaths: realpathSync",
      "snapshotInputPaths: readFileSync",
      "snapshotInputPaths: Bun.resolveSync",
      "snapshotInputPaths: statSync",
      "snapshotInputPaths: statSync",
      "snapshotInputPaths: readdirSync",
      "snapshotInputPaths: statSync",
      "snapshotInputPaths: readdirSync",
    ],
    "apps/api/src/tests/pglite-direct-snapshot.ts": [
      "buildSnapshot: Bun.spawn",
    ],
  });
});

// The builder runs in its own process, outside the graph of the test that
// starts it, so a read of another app there would select nothing.
test("no module the snapshot is built with reaches another app or an unnamed module", () => {
  const graph = buildImportGraph(path.resolve(import.meta.dir, ".."), [
    SNAPSHOT_BUILDER_PATH,
  ]);
  expect([...graph.failed]).toEqual([]);
  expect(graph.reaches.size).toBeGreaterThan(10);
  const reaching = [...graph.reaches].flatMap(([file, reach]) => {
    if (SNAPSHOT_MODULES.has(file)) {
      return [];
    }
    const found = reach === "all" ? ["all"] : [...reach];
    if (graph.computedImports.has(file)) {
      found.push("computed import");
    }
    return found.length === 0 ? [] : [{ file, found }];
  });
  expect(reaching).toEqual([]);
});

// timeout: Two walks over the real repository graph, like the tests above.
test("a real snapshot input selects every test that uses the snapshot", () => {
  const repositoryRoot = path.resolve(import.meta.dir, "..");
  const inputs = readSnapshotInputs(repositoryRoot) ?? new Set<string>();
  const changed = [...inputs].find(
    (file) =>
      file.startsWith("packages/") &&
      !Object.values(API_ALL_RULES).some((rule) => rule.test(file)),
  );
  if (changed === undefined) {
    expect.unreachable("a snapshot input outside the full-suite rules");
  }
  const tests = listApiTestPaths(path.join(repositoryRoot, "apps/api"));
  const graph = buildImportGraph(
    repositoryRoot,
    tests.map((file) => `apps/api/${file}`),
  );
  for (const file of SNAPSHOT_MODULES) {
    expect(graph.reaches.has(file), file).toBe(true);
  }
  const users = tests.filter((file) =>
    [...graph.closure(`apps/api/${file}`)].some((module) =>
      SNAPSHOT_MODULES.has(module),
    ),
  );
  expect(users.length).toBeGreaterThan(100);
  const selection = selectApiTestImpact({ changed: [changed] });
  if (selection.mode !== "all") {
    const selected = new Set(selection.files);
    expect(users.filter((file) => !selected.has(file))).toEqual([]);
  }
}, 120_000);

// timeout: builds the import graph of every API test once.
test("every declared input reader is an API test input no other module of an API test names", () => {
  const repositoryRoot = path.resolve(import.meta.dir, "..");
  const turbo = v.parse(
    v.object({
      tasks: v.object({
        "@stll/api#test": v.object({ inputs: v.array(v.string()) }),
      }),
    }),
    Bun.JSONC.parse(
      readFileSync(path.join(repositoryRoot, "turbo.json"), "utf-8"),
    ),
  );
  const graph = buildImportGraph(repositoryRoot, [
    ...listApiTestPaths(path.join(repositoryRoot, "apps/api")).map(
      (file) => `apps/api/${file}`,
    ),
    "apps/api/src/tests/setup-env.ts",
    ...API_TEST_RUNNER_ENTRYPOINTS,
  ]);
  // Every module the walk from the API tests visits, each analyzed once.
  const modules = new Set(graph.reaches.keys());
  // Fail closed: a graph that reaches nothing proves nothing.
  expect(modules.size).toBeGreaterThan(1000);
  for (const { input, reader } of API_INPUT_READERS) {
    expect(turbo.tasks["@stll/api#test"].inputs, input).toContain(
      `$TURBO_ROOT$/${input}`,
    );
    expect(modules.has(reader), reader).toBe(true);
    // The folder the input covers, named in a string as a reader would.
    const folder = path.posix.basename(path.posix.dirname(input));
    const escaped = folder.replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&");
    const named = new RegExp(`["'\`][^"'\`\\n]*${escaped}(?![\\w.-])`, "u");
    expect(
      [...modules].filter(
        (file) =>
          file !== reader &&
          /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) &&
          named.test(readFileSync(path.join(repositoryRoot, file), "utf-8")),
      ),
      input,
    ).toEqual([]);
  }
}, 120_000);

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkGeneratedTestDependencies } from "./check-generated-test-dependencies";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

type Fixture = {
  /** turbo.json `tasks` entries, keyed by task id. */
  readonly tasks: Record<
    string,
    {
      readonly dependsOn?: readonly string[];
      readonly inputs?: readonly string[];
      readonly outputs?: readonly string[];
    }
  >;
  readonly files: Record<string, string>;
};

const createRoot = ({ files, tasks }: Fixture): string => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-generated-tests-"));
  roots.push(root);
  const entries = {
    "turbo.json": JSON.stringify({ tasks }),
    "apps/beta/package.json": JSON.stringify({ name: "@stll/beta" }),
    ...files,
  };
  for (const [file, contents] of Object.entries(entries)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  return root;
};

describe("generated files a test loads", () => {
  const GENERATED = "apps/beta/src/words.gen.ts";
  const files = {
    "apps/alpha/package.json": JSON.stringify({
      name: "@stll/alpha",
      scripts: { test: "bun test", "test:property": "bun test" },
    }),
    // The test names the other app's module by path, two imports away from the
    // generated one.
    "apps/alpha/src/tests/helpers/page.ts":
      'const PAGE = new URL(\n  "../../../../beta/src/page.ts",\n  import.meta.url,\n).href;\nexport const loadPage = async () => await import(PAGE);\n',
    "apps/alpha/src/page.test.ts":
      'import { loadPage } from "./tests/helpers/page";\nawait loadPage();\n',
    "apps/beta/src/page.ts":
      'import { translate } from "./translate";\nexport const page = translate;\n',
    "apps/beta/src/translate.ts":
      'import { words } from "./words.gen";\nexport const translate = words;\n',
  };
  const generate = { outputs: ["src/words.gen.ts"] };

  test("fail while the test task does not wait for their task", () => {
    const tasks = {
      "@stll/alpha#test": { dependsOn: ["prepare"], inputs: [] },
      "@stll/beta#generate": generate,
    };
    const absent = checkGeneratedTestDependencies(createRoot({ tasks, files }));
    expect(absent).toHaveLength(1);
    expect(absent[0]).toContain(
      `@stll/alpha#test loads ${GENERATED}, an output of @stll/beta#generate`,
    );
    expect(absent[0]).toContain(
      `apps/alpha/src/page.test.ts -> apps/alpha/src/tests/helpers/page.ts -> apps/beta/src/page.ts -> apps/beta/src/translate.ts -> ${GENERATED}`,
    );
    // A copy some other task left behind changes nothing.
    expect(
      checkGeneratedTestDependencies(
        createRoot({
          tasks,
          files: { ...files, [GENERATED]: "export const words = 1;\n" },
        }),
      ),
    ).toEqual(absent);
  });

  test.each([
    { dependsOn: ["@stll/beta#generate"], name: "directly" },
    { dependsOn: ["prepare"], name: "through another task" },
  ])("pass once their task runs first, $name", ({ dependsOn }) => {
    expect(
      checkGeneratedTestDependencies(
        createRoot({
          tasks: {
            "@stll/alpha#prepare": { dependsOn: ["@stll/beta#generate"] },
            "@stll/alpha#test": { dependsOn, inputs: [] },
            "@stll/beta#generate": generate,
          },
          files,
        }),
      ),
    ).toEqual([]);
  });

  test("each test task answers for the files it runs", () => {
    const errors = checkGeneratedTestDependencies(
      createRoot({
        tasks: {
          "@stll/alpha#test": {
            dependsOn: ["@stll/beta#generate"],
            inputs: [],
          },
          "@stll/beta#generate": generate,
          "test:property": { dependsOn: [], inputs: [] },
        },
        files: {
          ...files,
          "apps/alpha/src/page.test.ts": `${files["apps/alpha/src/page.test.ts"]}// fc.assert\n`,
        },
      }),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toStartWith("@stll/alpha#test:property loads");
  });

  describe("named by path without an import that leads there", () => {
    const direct = {
      ...files,
      "apps/alpha/src/tests/helpers/page.ts":
        'const WORDS = new URL(\n  "../../../../beta/src/words.gen.ts",\n  import.meta.url,\n).href;\nexport const loadPage = async () => await import(WORDS);\n',
    };
    const tasks = (dependsOn: readonly string[]) => ({
      "@stll/alpha#test": { dependsOn, inputs: [] },
      "@stll/beta#generate": generate,
    });

    test.each([
      { name: "absent", present: {} },
      {
        name: "present",
        present: { [GENERATED]: "export const words = 1;\n" },
      },
    ])("count while the file is $name", ({ present }) => {
      const check = (dependsOn: readonly string[]) =>
        checkGeneratedTestDependencies(
          createRoot({
            tasks: tasks(dependsOn),
            files: { ...direct, ...present },
          }),
        );
      expect(check([])).toEqual([
        expect.stringContaining(
          `apps/alpha/src/tests/helpers/page.ts -> ${GENERATED}`,
        ),
      ]);
      expect(check(["@stll/beta#generate"])).toEqual([]);
    });
  });

  describe("an output of a task every package shares", () => {
    const shared = {
      ...files,
      "apps/beta/package.json": JSON.stringify({
        name: "@stll/beta",
        scripts: { generate: "bun generate.ts" },
      }),
    };
    const check = (
      tasks: Fixture["tasks"],
      dependsOn: readonly string[] = [],
      inFiles: Fixture["files"] = shared,
    ) =>
      checkGeneratedTestDependencies(
        createRoot({
          tasks: { "@stll/alpha#test": { dependsOn, inputs: [] }, ...tasks },
          files: inFiles,
        }),
      );

    test("belongs to each package with that script", () => {
      expect(check({ generate })).toEqual([
        expect.stringContaining(
          `${GENERATED}, an output of @stll/beta#generate,`,
        ),
      ]);
      expect(check({ generate }, ["@stll/beta#generate"])).toEqual([]);
      expect(check({ generate }, [], files)).toEqual([]);
    });

    test("gives way to the package's own entry", () => {
      const own = { outputs: ["src/other.gen.ts"] };
      expect(check({ generate, "@stll/beta#generate": own })).toEqual([]);
    });
  });

  test("an output a task excludes is not its own", () => {
    const check = (outputs: readonly string[]) =>
      checkGeneratedTestDependencies(
        createRoot({
          tasks: {
            "@stll/alpha#test": { dependsOn: [], inputs: [] },
            "@stll/beta#generate": { outputs },
          },
          files,
        }),
      );
    expect(check(["src/*.gen.ts"])).toHaveLength(1);
    expect(check(["src/*.gen.ts", "!src/words.gen.ts"])).toEqual([]);
    expect(check(["!src/words.*", "src/*.gen.ts"])).toEqual([]);
  });
});

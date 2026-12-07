import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const OWNER_IMPORT =
  'import { resolveRuntimeWorkerPath as resolve, resolveYaraRulesDir } from "@/api/lib/runtime-worker-path";';

const lint = async (
  source: string,
  sourcePath = "apps/api/src/lib/billing/session.ts",
) =>
  await lintSingleRule("no-source-relative-runtime-path", source, {
    sourcePath,
    cwd: "scratch",
  });

describe.serial("source-relative runtime paths", () => {
  test("reports every read of the module's source location", async () => {
    const cases = [
      'new URL("worker.ts", import.meta.url);',
      'import.meta.resolve("pkg/wasm");',
      "import.meta.dir;",
      "import.meta.dirname;",
      "import.meta.path;",
      "import.meta.filename;",
      "import.meta.file;",
      'import.meta.resolveSync("pkg");',
      "const { dir } = import.meta;",
      "const meta = import.meta;",
      "__dirname;",
      "__filename;",
      'require.resolve("pkg");',
    ];
    const results = await Promise.all(cases.map(async (body) => lint(body)));
    expect(results).toEqual(cases.map(() => [1]));
  });

  test("accepts the runtime path owner's sourceDir and nothing that imitates it", async () => {
    const [owned, aliasedOwner, local, nested, computed] = await Promise.all([
      lint(
        `${OWNER_IMPORT}\nresolve({ outputFile: "pdf-worker.js", sourceDir: import.meta.dir, sourceFile: "pdf-worker.ts" });`,
      ),
      lint(
        `${OWNER_IMPORT}\nresolveYaraRulesDir({ sourceDir: import.meta.dir, sourceFile: "yara" });`,
      ),
      lint(
        "const resolve = (input: object) => input;\nresolve({ sourceDir: import.meta.dir });",
      ),
      lint(
        `${OWNER_IMPORT}\nresolve({ nested: { sourceDir: import.meta.dir } });`,
      ),
      lint(`${OWNER_IMPORT}\nresolve({ sourceDir: import.meta.url });`),
    ]);
    expect({ owned, aliasedOwner, local, nested, computed }).toEqual({
      owned: [],
      aliasedOwner: [],
      local: [2],
      nested: [2],
      computed: [2],
    });
  });

  test("accepts the entry itself, import.meta.main and shadowed names", async () => {
    const results = await Promise.all([
      lint(
        "new Worker(Bun.main);\nimport.meta.main;\nimport.meta.env.NODE_ENV;",
      ),
      lint("const __dirname = '/srv';\n__dirname;"),
      lint(
        "const require = { resolve: (x: string) => x };\nrequire.resolve('x');",
      ),
      lint("const value = { __dirname: 1 };\nvalue.__dirname;"),
    ]);
    expect(results).toEqual([[], [], [], []]);
  });

  test("leaves tests alone", async () => {
    expect(
      await lint(
        'new URL("fixture.json", import.meta.url);',
        "apps/api/src/lib/billing/session.test.ts",
      ),
    ).toEqual([]);
  });
});

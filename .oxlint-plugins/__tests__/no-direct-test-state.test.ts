import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import { rejectionOf } from "@stll/property-testing/rejection";

import { configExportsOf } from "../no-direct-test-state.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CONFIG_MODULE_SOURCE =
  'import { createServerEnv } from "@stll/env";\nexport const settings = createServerEnv({});\nexport const read = () => settings;\n';

/** Runs `body` with a scratch directory under `parent`, removed afterwards. */
const withDirectory = async (
  parent: string,
  body: (directory: string) => Promise<void>,
) => {
  const directory = mkdtempSync(path.join(parent, "no-direct-test-state-"));
  try {
    await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const RULE = "no-direct-test-state";
const lint = async (source: string) =>
  lintSingleRule(RULE, source, { sourcePath: "source.test.ts" });

describe(RULE, () => {
  test("reports mutations and fixture lifecycle violations unconditionally", async () => {
    const source = [
      'import { test } from "bun:test";',
      'import { createTestState } from "@stll/test-state";',
      "createTestState({ file: import.meta.path, config: {} });",
      'process.env.A = "changed";',
      "delete process.env.B;",
      'test.concurrent("shared state", () => {});',
    ].join("\n");
    expect(await lint(source)).toEqual([4, 5, 6]);
  });

  test("rejects environment assignment, delete, update and replacement", async () => {
    expect(
      await lint(
        'process.env["A"] = "x";\ndelete process.env.A;\nprocess.env.A ??= "x";\nprocess.env.A++;\nprocess.env = {};',
      ),
    ).toEqual([1, 2, 3, 4, 5]);
  });

  test("follows env/config aliases, namespace imports and dynamic imports", async () => {
    expect(
      await lint(
        'import { env as config } from "@/api/env";\nimport * as api from "@/api/env";\nconst alias = config;\nalias.AI_PROVIDER = "openai";\ndelete api.env.OPENAI_API_KEY;\nconst { env: dynamic } = await import("@/api/env");\ndynamic.USE_MOCK_AI = true;',
      ),
    ).toEqual([4, 5, 7]);
  });

  test("rejects direct and destructured state targets in both loop forms", async () => {
    expect(
      await lint(
        'import { env } from "@/api/env";\nfor (process.env.A of ["changed"]) {}\nfor (env.AI_PROVIDER in { openai: true }) {}\nfor ([process.env.A] of [["changed"]]) {}\nfor ({ a: env.AI_PROVIDER } of [{ a: "openai" }]) {}\nfor ([process.env.A] in { changed: true }) {}\nfor ({ a: env.AI_PROVIDER } in { changed: true }) {}',
      ),
    ).toEqual([2, 3, 4, 5, 6, 7]);
    expect(
      await lint(
        'for (const value of ["changed"]) {}\nfor (const key in { changed: true }) {}',
      ),
    ).toEqual([]);
  });

  test("follows process aliases and destructured env bindings", async () => {
    expect(
      await lint(
        'import proc, { env as imported } from "node:process";\nconst p = process;\nconst { env: variables } = p;\nvariables.A = "x";\nproc.env.A = "x";\nimported.A = "x";\nglobalThis.process["env"].A = "x";',
      ),
    ).toEqual([4, 5, 6, 7]);
  });

  test("follows later assignments and destructured configuration objects", async () => {
    expect(
      await lint(
        'import { env } from "@/api/env";\nconst { API_FEATURE_ACCESS_GRANTS: grants } = env;\ngrants.example = true;\nlet variables;\nvariables = process.env;\nvariables.A = "x";\nconst assign = Object.assign;\nassign(env, {});\nReflect.defineProperty(env, "AI_PROVIDER", { value: "openai" });',
      ),
    ).toEqual([3, 6, 8, 9]);
  });

  test("rejects reflective writes and destructuring assignment targets", async () => {
    expect(
      await lint(
        'import { env } from "@/api/env";\nObject.assign(env, { AI_PROVIDER: "openai" });\nObject.defineProperty(process.env, "A", { value: "x" });\nReflect.set(env, "USE_MOCK_AI", true);\nReflect.deleteProperty(process.env, "A");\n({ value: process.env.A } = input);\n[env.AI_PROVIDER] = input;',
      ),
    ).toEqual([2, 3, 4, 5, 6, 7]);
  });

  test("rejects Bun.env writes through the global, imports and aliases", async () => {
    expect(
      await lint(
        'import bun, { env as bunEnv } from "bun";\nBun.env.A = "x";\ndelete Bun.env.A;\nglobalThis.Bun.env.A = "x";\nbun.env.A = "x";\nbunEnv.A = "x";\nconst { env: variables } = Bun;\nvariables.A = "x";\nObject.assign(Bun.env, { A: "x" });\nconst value = Bun.env.A;\nconst shadowed = (Bun) => { Bun.env.A = "x"; };',
      ),
    ).toEqual([2, 3, 4, 5, 6, 8, 9]);
  });

  test("rejects state writes in API test helpers but not in registered preloads", async () => {
    const write =
      'process.env.A = "x";\nBun.env.B = "y";\nconst read = process.env.A;';
    const at = async (sourcePath: string) =>
      await lintSingleRule(RULE, write, { sourcePath, cwd: "scratch" });
    const [helper, runnerPreload, bunfigPreload, product] = await Promise.all([
      at("apps/api/src/tests/helpers/chat-harness.ts"),
      at("apps/api/src/tests/setup-env.ts"),
      at("apps/api/src/tests/statement-ceiling-hooks.ts"),
      at("apps/api/src/lib/configuration.ts"),
    ]);

    expect({ helper, runnerPreload, bunfigPreload, product }).toEqual({
      helper: [1, 2],
      runnerPreload: [],
      bunfigPreload: [],
      product: [],
    });
  });

  test("a shared module creates no fixture when it loads", async () => {
    const source = [
      'import { createTestState as create } from "@stll/test-state";',
      'import * as fixtures from "@stll/test-state";',
      "const options = { file: import.meta.path, config: {} };",
      "const state = create(options);",
      "export const held = { state: fixtures.createTestState(options) };",
      "export const now = (() => create(options))();",
      "export const open = () => create(options);",
      "export function start() { const own = create(options); return own; }",
      "export class Suite { begin() { return create(options); } }",
    ].join("\n");
    const at = async (sourcePath: string) =>
      await lintSingleRule(RULE, source, { sourcePath, cwd: "scratch" });
    const refused = [4, 5, 6];
    for (const sourcePath of [
      "apps/api/src/tests/helpers/shared-workflow.ts",
      "apps/api/src/tests/setup-env.ts",
      "apps/web/src/test/render-state.tsx",
      "packages/folio/src/testing/state.ts",
      "scripts/test-support.mjs",
    ]) {
      expect(await at(sourcePath), sourcePath).toEqual(refused);
    }
  });

  test("a shared module outside the API test tree is held to its fixtures alone", async () => {
    const source = [
      'import { createTestState, withTestConfig } from "@stll/test-state";',
      'process.env.A = "x";',
      'Object.assign(process.env, { A: "x" });',
      "export const open = (config) => createTestState({ file: import.meta.path, config });",
      "export const scoped = async (config, run) => await withTestConfig(config, run);",
    ].join("\n");
    expect(
      await lintSingleRule(RULE, source, {
        sourcePath: "packages/folio/src/testing/state.ts",
        cwd: "scratch",
      }),
    ).toEqual([]);
  });

  test("a module's own createTestState is not the fixture", async () => {
    expect(
      await lintSingleRule(
        RULE,
        "const createTestState = () => ({});\nexport const state = createTestState();",
        { sourcePath: "packages/render-probe/src/guard.ts", cwd: "scratch" },
      ),
    ).toEqual([]);
  });

  test("follows parameter defaults, destructuring defaults and assignments", async () => {
    expect(
      await lint(
        [
          "const configure = (environment = process.env) => {",
          '  environment["DATABASE_URL"] = "x";',
          "};",
          "function viaBun(environment = Bun.env) {",
          '  environment.A = "x";',
          "}",
          'const destructured = ({ environment = process.env } = {}) => { environment.A = "x"; };',
          'const [listed = process.env] = [];\nlisted.A = "x";',
          'const { nested: { env: deep } = process } = {};\ndeep.A = "x";',
          'const reassigned = (environment) => { environment = process.env; environment.A = "x"; };',
          'let later;\n({ env: later } = process);\nlater.A = "x";',
          'const host = (owner = process) => { owner.env.A = "x"; };',
          'import { env } from "@/api/env";\nconst parsed = (config = env) => { config.USE_MOCK_AI = true; };',
        ].join("\n"),
      ),
    ).toEqual([2, 5, 7, 9, 11, 12, 15, 16, 18]);
  });

  test("accepts reads, fixture calls, unrelated objects and shadowed names", async () => {
    expect(
      await lint(
        'import { env } from "@/api/env";\nconst value = process.env.A;\nconst copy = { ...env };\ncopy.AI_PROVIDER = "openai";\nstate.setEnv("A", "x");\nstate.setConfig("AI_PROVIDER", "openai");\nconst local = { env: {} };\nlocal.env.A = "x";\nconst shadowed = (process) => { process.env.A = "x"; };\nconst other = (env) => { env.AI_PROVIDER = "openai"; };',
      ),
    ).toEqual([]);
  });

  test("tells an object-rest copy from an alias of the state", async () => {
    expect(
      await lint(
        [
          'const { ...copy } = process.env;\ncopy.A = "x";',
          'const { env: { ...envCopy } } = process;\nenvCopy.A = "x";',
          'const alias = process.env;\nalias.A = "x";',
          'const { ...host } = process;\nhost.env.A = "x";',
          'import { env } from "@/api/env";\nconst { ...settings } = env;\nsettings.KILL_SWITCHES.chat = true;\nsettings.AI_PROVIDER = "openai";',
          "const settingsAlias = settings;",
          "settingsAlias.KILL_SWITCHES.chat = true;",
          'settingsAlias.AI_PROVIDER = "openai";',
          "const { KILL_SWITCHES } = settings;",
          "KILL_SWITCHES.chat = true;",
          "const { ...copyOfCopy } = settings;",
          'copyOfCopy.AI_PROVIDER = "openai";',
          "copyOfCopy.KILL_SWITCHES.chat = true;",
        ].join("\n"),
      ),
    ).toEqual([6, 8, 11, 14, 17, 20]);
  });

  test("guards every validated configuration object a config module builds", async () => {
    expect(
      await lint(
        [
          'import { envBase, corpusStorageMode } from "@/api/env-base";',
          'import { envDocumentProcessingWorker as worker } from "@/api/env-document-processing-worker";',
          'import { envConverter } from "@/api/env-converter";',
          'import { envBaseServerSchema } from "@/api/env-base-schema";',
          'envBase.CORPUS_STORAGE_MODE = "off";',
          'Object.assign(envBase, { CORPUS_MEMBER_LAYOUT: "packs" });',
          "worker.SCHEDULED_JOBS_MODE = undefined;",
          'Reflect.set(envConverter, "A", "x");',
          "const mode = corpusStorageMode();",
          "envBaseServerSchema.A = undefined;",
        ].join("\n"),
      ),
    ).toEqual([5, 6, 7, 8]);
  });

  test("treats object spreads and Object.assign results as copies", async () => {
    expect(
      await lint(
        [
          'import { env } from "@/api/env";',
          "const copy = { ...env };",
          'copy.AI_PROVIDER = "openai";',
          "copy.KILL_SWITCHES.chat = true;",
          "const assigned = Object.assign({}, env);",
          'assigned.AI_PROVIDER = "openai";',
          "assigned.KILL_SWITCHES.chat = true;",
          "const held = { settings: env };",
          'held.settings.AI_PROVIDER = "openai";',
          'held.other = "x";',
        ].join("\n"),
      ),
    ).toEqual([4, 7, 9]);
  });

  test("reports reflective writes into the state or a copy's shared values", async () => {
    expect(
      await lint(
        [
          'import { env } from "@/api/env";',
          "const copy = { ...env };",
          'Reflect.set(copy, "AI_PROVIDER", "openai");',
          'Reflect.set(copy.KILL_SWITCHES, "chat", true);',
          'Reflect.defineProperty(copy.KILL_SWITCHES, "chat", { value: true });',
          'Object.defineProperty(env, "AI_PROVIDER", { value: "openai" });',
          'Object.assign(copy, { AI_PROVIDER: "openai" });',
          "Object.assign(copy.KILL_SWITCHES, { chat: true });",
          "const assign = Object.assign;",
          "assign(Object.assign({}, env).KILL_SWITCHES, { chat: true });",
        ].join("\n"),
      ),
    ).toEqual([4, 5, 6, 8, 10]);
  });

  test("a literal holding state shares every key, fresh values included", async () => {
    expect(
      await lint(
        [
          'import { env } from "@/api/env";',
          // Accepted fail-closed false positive: keep test-owned objects out
          // of a literal that holds state.
          "const held = { settings: env, owned: {} };",
          "held.owned.value = 1;",
          'held.settings.AI_PROVIDER = "openai";',
          "function* swap() { this.owned = process.env; }",
          "const iterated = { shared: process.env, owned: {}, [Symbol.iterator]: swap };",
          "[...iterated];",
          'iterated.owned.FLAG = "x";',
          "const method = { shared: process.env, owned: {}, replace() { this.owned = process.env; } };",
          "const methodAlias = method;",
          "methodAlias.replace();",
          'method.owned.FLAG = "x";',
          "const getter = { shared: process.env, get owned() { return process.env; } };",
          'getter.owned.FLAG = "x";',
          "const fresh = { owned: {} };",
          "fresh.owned.value = 1;",
        ].join("\n"),
      ),
    ).toEqual([3, 4, 8, 12, 14]);
  });

  test("files outside the rule's scope resolve no configuration modules", async () => {
    await withDirectory(import.meta.dirname, async (directory) => {
      const broken = path.join(directory, "broken.ts");
      writeFileSync(
        broken,
        'import { createServerEnv } from "@stll/env";\nexport const = ;\n',
      );
      // The source is written to a scratch directory directly under the
      // temporary root, so this specifier reaches the broken module.
      const specifier = repoRelativePath(
        path.join(realpathSync(tmpdir()), "scratch"),
        broken.slice(0, -".ts".length),
      );
      const source = `import { settings } from "${specifier}";\nsettings.A = "x";`;
      expect(
        await lintSingleRule(RULE, source, { sourcePath: "product.ts" }),
      ).toEqual([]);
      expect(String(await rejectionOf(lint(source)))).toContain(
        `Cannot parse ${broken}`,
      );
      expect(() =>
        configExportsOf(repoRelativePath(REPO_ROOT, broken).slice(0, -3)),
      ).toThrow(`Cannot parse ${broken}`);
    });
  });

  test("resolves only source modules and treats a missing candidate as no match", async () => {
    await withDirectory(import.meta.dirname, async (directory) => {
      const indexed = path.join(directory, "indexed");
      mkdirSync(indexed);
      writeFileSync(path.join(indexed, "index.ts"), CONFIG_MODULE_SOURCE);
      writeFileSync(path.join(directory, "data.json"), "{}\n");
      writeFileSync(path.join(directory, "styles.css"), "a {}\n");
      const source = [
        `import data from "${path.join(directory, "data.json")}";`,
        `import styles from "${path.join(directory, "styles.css")}";`,
        `import { settings } from "${indexed}";`,
        `import { absent } from "${path.join(directory, "absent")}";`,
        "data.A = 1;",
        "styles.A = 1;",
        "settings.A = 1;",
        "absent.A = 1;",
      ].join("\n");
      expect(await lint(source)).toEqual([7]);
    });
  });

  test("reads configuration modules inside the repository only", async () => {
    await withDirectory(tmpdir(), async (outside) => {
      writeFileSync(path.join(outside, "config.ts"), CONFIG_MODULE_SOURCE);
      const source = `import { settings } from "../${path.basename(outside)}/config";\nsettings.A = "x";`;
      expect(await lint(source)).toEqual([]);
      expect(
        configExportsOf(
          repoRelativePath(REPO_ROOT, path.join(outside, "config")),
        ),
      ).toEqual(new Set());
    });
  });

  test("a changed configuration module is read again", async () => {
    await withDirectory(import.meta.dirname, async (directory) => {
      const file = path.join(directory, "config.ts");
      const moduleId = repoRelativePath(
        REPO_ROOT,
        path.join(directory, "config"),
      );
      writeFileSync(file, CONFIG_MODULE_SOURCE);
      expect(configExportsOf(moduleId)).toEqual(new Set(["settings"]));
      writeFileSync(
        file,
        CONFIG_MODULE_SOURCE.replace("settings", "renamed").replace(
          "=> settings",
          "=> renamed",
        ),
      );
      // A fixed modification time, unlike the write's own.
      utimesSync(file, 4_102_444_800, 4_102_444_800);
      expect(configExportsOf(moduleId)).toEqual(new Set(["renamed"]));
    });
  });

  test("does not exempt a test just because it shares the owner name", async () => {
    expect(
      await lintSingleRule(RULE, 'process.env.A = "x";', {
        sourcePath: "test-state.test.ts",
      }),
    ).toEqual([1]);
  });

  test("requires serial execution in files using a state fixture", async () => {
    expect(
      await lint(
        'import { test as run } from "bun:test";\nimport { createTestState as fixture } from "@stll/test-state";\nfixture({ file: import.meta.path, config: {} });\nrun.concurrent("shared state", () => {});',
      ),
    ).toEqual([4]);
    expect(
      await lint(
        'import { test } from "bun:test";\ntest.concurrent("independent", () => {});',
      ),
    ).toEqual([]);
  });

  test("recognises the fixture by package name and by relative path inside its package", async () => {
    const concurrentFixture = (specifier: string) =>
      `import { test } from "bun:test";\nimport { createTestState } from "${specifier}";\ncreateTestState({ file: import.meta.path, config: {} });\ntest.concurrent("shared state", () => {});`;
    const [byPackage, byRelativePath, outsidePackage] = await Promise.all([
      lintSingleRule(RULE, concurrentFixture("@stll/test-state"), {
        sourcePath: "packages/test-state/src/consumer.test.ts",
        cwd: "scratch",
      }),
      lintSingleRule(RULE, concurrentFixture("./test-state"), {
        sourcePath: "packages/test-state/src/consumer.test.ts",
        cwd: "scratch",
      }),
      lintSingleRule(RULE, concurrentFixture("./test-state"), {
        sourcePath: "packages/other/src/consumer.test.ts",
        cwd: "scratch",
      }),
    ]);
    expect(byPackage).toEqual([4]);
    expect(byRelativePath).toEqual([4]);
    expect(outsidePackage).toEqual([]);
  });

  test("rejects setup registered before the fixture, including aliased hooks", async () => {
    expect(
      await lint(
        'import { beforeEach as setup } from "bun:test";\nimport { createTestState } from "@stll/test-state";\nsetup(() => state.setEnv("A", "setup"));\nconst state = createTestState({ file: import.meta.path, config: {} });',
      ),
    ).toEqual([3]);
    expect(
      await lint(
        'import { test } from "bun:test";\nimport { createTestState } from "@stll/test-state";\ntest.each([1])("early", () => {});\nconst state = createTestState({ file: import.meta.path, config: {} });',
      ),
    ).toEqual([3]);
  });

  test("requires file registration scope and fixture-owned beforeAll setup", async () => {
    expect(
      await lint(
        'import { describe } from "bun:test";\nimport { createTestState } from "@stll/test-state";\ndescribe("nested", () => {\n  createTestState({ file: import.meta.path, config: {} });\n});',
      ),
    ).toEqual([3, 4]);
    expect(
      await lint(
        'import { beforeAll } from "bun:test";\nimport { createTestState } from "@stll/test-state";\nconst state = createTestState({ file: import.meta.path, config: {} });\nbeforeAll(() => state.setEnv("A", "setup"));',
      ),
    ).toEqual([4]);
    expect(
      await lint(
        'import { beforeEach, afterEach, describe } from "bun:test";\nimport { createTestState } from "@stll/test-state";\nconst state = createTestState({ file: import.meta.path, config: {} });\nbeforeEach(() => state.setEnv("A", "setup"));\nafterEach(() => state.setEnv("A", "teardown"));\ndescribe("nested", () => { state.beforeAll(() => state.setEnv("A", "file")); });',
      ),
    ).toEqual([]);
  });

  test("the planted file remains rejected with its suppressions removed", async () => {
    const fixture = readFileSync(
      path.join(
        import.meta.dirname,
        "../__fixtures__/no-direct-test-state.fixture.test.ts",
      ),
      "utf-8",
    ).replaceAll(/^\/\/ oxlint-disable-next-line .*\n/gmu, "");
    expect((await lint(fixture)).length).toBe(2);
  });
});

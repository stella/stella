import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { withTestConfig } from "./test-state";

const runLifecycleFixture = (source: string | readonly string[]) => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-state-lifecycle-"));
  const token = Bun.randomUUIDv7().replaceAll("-", "_");
  const existingKey = `STELLA_TEST_STATE_EXISTING_${token}`;
  const absentKey = `STELLA_TEST_STATE_ABSENT_${token}`;
  const helper = path.join(import.meta.dir, "test-state.ts");
  const guard = path.join(import.meta.dir, "env-write-guard.ts");
  try {
    writeFileSync(
      path.join(directory, "shared-state.ts"),
      'export const shared = { config: { value: "original-config" }, completedFiles: 0 };\n',
    );
    const sources = typeof source === "string" ? [source] : source;
    const files = sources.map((fixture, index) => {
      const file = path.join(directory, `lifecycle-${index}.test.ts`);
      writeFileSync(
        file,
        `import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTestState, withTestConfig } from ${JSON.stringify(helper)};
import { guardEnvWrites } from ${JSON.stringify(guard)};
import { shared } from "./shared-state.ts";
const existingKey = ${JSON.stringify(existingKey)};
const absentKey = ${JSON.stringify(absentKey)};
${fixture}
`,
      );
      return file;
    });
    const child = Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "test", ...files],
      cwd: directory,
      env: { [existingKey]: "original-env" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    return {
      exitCode: child.exitCode,
      output: child.stdout.toString() + child.stderr.toString(),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("restoring fixtures preserve file defaults and original configuration descriptors", () => {
  const child = runLifecycleFixture(`
const config: { value: string; undef: string | undefined; absent?: string } = {
  value: "original-config",
  undef: undefined,
};
Object.defineProperty(config, "undef", {
  value: undefined, writable: true, configurable: true, enumerable: false,
});

const originalDescriptors = Object.getOwnPropertyDescriptors(config);
const state = createTestState({ file: import.meta.path, config });
state.setEnv(existingKey, "file-env");
state.setEnv(absentKey, "file-absent-env");
state.setConfig("value", "file-config");
state.setConfig("undef", "file-undefined-config");
let restoredTests = 0;
afterEach(() => {
  expect(process.env[existingKey]).toBe("file-env");
  expect(process.env[absentKey]).toBe("file-absent-env");
  expect(config.value).toBe("file-config");
  expect(Object.getOwnPropertyDescriptor(config, "undef")).toEqual({
    value: "file-undefined-config", writable: true, configurable: true, enumerable: false,
  });
  expect(Object.hasOwn(config, "absent")).toBe(false);
  restoredTests += 1;
});
afterAll(() => {
  expect(restoredTests).toBe(3);
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  expect(Object.getOwnPropertyDescriptors(config)).toEqual(originalDescriptors);
  console.log("FILE_CLEANUP_VERIFIED");
});
test("repeated first writes capture each test original once", () => {
  expect(config.value).toBe("file-config");
  state.setConfig("value", "first");
  state.setConfig("value", "second");
  state.patchConfig({ value: "third", absent: "first" });
  state.setConfig("absent", "second");
  state.setEnv(existingKey, "first-env");
  state.setEnv(existingKey, "second-env");
  expect(config.value).toBe("third");
  expect(config.absent).toBe("second");
  expect(process.env[existingKey]).toBe("second-env");
});
test("deletion restores existing env and property descriptors", () => {
  expect(config.value).toBe("file-config");
  expect(process.env[existingKey]).toBe("file-env");
  state.deleteEnv(existingKey);
  state.deleteEnv(absentKey);
  state.deleteConfig("undef");
  state.setConfig("undef", undefined);
  state.setConfig("absent", undefined);
  expect(process.env[existingKey]).toBeUndefined();
  expect(process.env[absentKey]).toBeUndefined();
  expect(Object.getOwnPropertyDescriptor(config, "undef")?.enumerable).toBe(true);
  expect(Object.hasOwn(config, "absent")).toBe(true);
});
test("later tests retain defaults after multiple restores", () => {
  expect(config.value).toBe("file-config");
  expect(config.undef).toBe("file-undefined-config");
  expect(Object.hasOwn(config, "absent")).toBe(false);
  state.patchConfig({ value: "patched", undef: undefined, absent: "patched" });
  state.deleteConfig("absent");
  state.setConfig("absent", "last");
  expect(config.absent).toBe("last");
});
`);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("FILE_CLEANUP_VERIFIED");
  expect(child.output).toContain("3 pass");
});

test("restoring fixtures restore setter-backed values and accessor descriptors at every lifecycle boundary", () => {
  const child = runLifecycleFixture(`
let backing = "original-accessor";
const config = {
  get value() { return backing; },
  set value(value: string) { backing = value; },
  ordinary: "original-data",
};
const originalDescriptors = Object.getOwnPropertyDescriptors(config);
const state = createTestState({ file: import.meta.path, config });
state.setConfig("value", "file-accessor");
state.setConfig("ordinary", "file-data");
let restoredTests = 0;
afterEach(() => {
  expect(backing).toBe("file-accessor");
  expect(config.value).toBe("file-accessor");
  expect(config.ordinary).toBe("file-data");
  expect(Object.getOwnPropertyDescriptor(config, "value")).toEqual(originalDescriptors.value);
  restoredTests += 1;
});
afterAll(() => {
  expect(restoredTests).toBe(2);
  expect(backing).toBe("original-accessor");
  expect(config.value).toBe("original-accessor");
  expect(config.ordinary).toBe("original-data");
  expect(Object.getOwnPropertyDescriptors(config)).toEqual(originalDescriptors);
  console.log("ACCESSOR_CLEANUP_VERIFIED");
});
test("first writes retain the original backing value across repeated mutations", () => {
  state.setConfig("value", "first");
  state.patchConfig({ value: "second", ordinary: "changed-data" });
  expect(backing).toBe("second");
  expect(config.value).not.toBe("file-accessor");
});
test("descriptor replacement restores the original accessor and its backing value", () => {
  expect(backing).toBe("file-accessor");
  state.setConfig("value", "changed-backing");
  state.deleteConfig("value");
  state.setConfig("value", "temporary-data");
  expect(Object.getOwnPropertyDescriptor(config, "value")?.get).toBeUndefined();
  expect(config.value).toBe("temporary-data");
  expect(backing).toBe("changed-backing");
});
`);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("ACCESSOR_CLEANUP_VERIFIED");
  expect(child.output).toContain("2 pass");
});

test("restoring fixtures clean test and file state after a thrown test failure", () => {
  const child = runLifecycleFixture(`
const config = { value: "original-config" };
const state = createTestState({ file: import.meta.path, config });
state.setConfig("value", "file-config");
state.setEnv(existingKey, "file-env");
let failedTestRestored = false;
afterEach(() => {
  expect(config.value).toBe("file-config");
  expect(process.env[existingKey]).toBe("file-env");
  expect(process.env[absentKey]).toBeUndefined();
  failedTestRestored = true;
  console.log("FAILED_TEST_CLEANUP_VERIFIED");
});
afterAll(() => {
  expect(failedTestRestored).toBe(true);
  expect(config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("FAILED_FILE_CLEANUP_VERIFIED");
});
test("planted test failure", () => {
  state.setConfig("value", "leaked-config");
  state.setEnv(existingKey, "leaked-env");
  state.setEnv(absentKey, "created-env");
  throw new Error("planted lifecycle failure");
});
`);
  expect(child.exitCode, child.output).toBe(1);
  expect(child.output).toContain("planted lifecycle failure");
  expect(child.output).toContain("FAILED_TEST_CLEANUP_VERIFIED");
  expect(child.output).toContain("FAILED_FILE_CLEANUP_VERIFIED");
  expect(child.output).toContain("1 fail");
});

test("restoring fixtures retain distinct symbol identities and conditional env defaults", () => {
  const child = runLifecycleFixture(`
const first = Symbol("same-description");
const second = Symbol("same-description");
const config = { [first]: "original-first", [second]: "original-second" };
const state = createTestState({ file: import.meta.path, config });
state.setEnvIfAbsent(existingKey, "must-not-replace-original");
state.setEnvIfAbsent(absentKey, "file-default");
state.setConfig(first, "file-first");
state.setConfig(second, "file-second");
afterEach(() => {
  expect(config[first]).toBe("file-first");
  expect(config[second]).toBe("file-second");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBe("file-default");
});
afterAll(() => {
  expect(config[first]).toBe("original-first");
  expect(config[second]).toBe("original-second");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("SYMBOL_AND_CONDITIONAL_CLEANUP_VERIFIED");
});
test("conditional setup fills only absent keys and captures symbols independently", () => {
  expect(first).not.toBe(second);
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBe("file-default");
  state.setConfig(first, "test-first");
  state.setConfig(second, "test-second");
  state.patchConfig({ [first]: "patched-first", [second]: "patched-second" });
  state.setEnvIfAbsent(existingKey, "must-not-replace-test-value");
  state.deleteEnv(absentKey);
  state.setEnvIfAbsent(absentKey, "test-default");
  expect(config[first]).toBe("patched-first");
  expect(config[second]).toBe("patched-second");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBe("test-default");
});
`);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("SYMBOL_AND_CONDITIONAL_CLEANUP_VERIFIED");
});

test("restoring fixtures reject duplicate file registration before state changes", () => {
  const child = runLifecycleFixture(`
const config = { value: "original-config" };
createTestState({ file: import.meta.path, config });
test("duplicate registration fails before either config is touched", () => {
  const otherConfig = { value: "other-original" };
  expect(() => createTestState({ file: import.meta.path, config: otherConfig }))
    .toThrow("Register one test state fixture per file: " + import.meta.path);
  expect(config.value).toBe("original-config");
  expect(otherConfig.value).toBe("other-original");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("DUPLICATE_REGISTRATION_REJECTED");
});
`);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("DUPLICATE_REGISTRATION_REJECTED");
});

test("restoring fixtures clean each file before the next file reuses the helper module", () => {
  const child = runLifecycleFixture([
    `
const state = createTestState({ file: import.meta.path, config: shared.config });
state.setEnv(existingKey, "first-file-env");
state.setEnv(absentKey, "first-file-created-env");
state.setConfig("value", "first-file-config");
afterAll(() => {
  expect(shared.config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  shared.completedFiles += 1;
  console.log("FIRST_FILE_CLEANUP_VERIFIED");
});
test("first file owns its top-level defaults", () => {
  expect(shared.config.value).toBe("first-file-config");
  expect(process.env[existingKey]).toBe("first-file-env");
  state.setConfig("value", "first-test-config");
});
`,
    `
expect(shared.completedFiles).toBe(1);
expect(shared.config.value).toBe("original-config");
expect(process.env[existingKey]).toBe("original-env");
expect(process.env[absentKey]).toBeUndefined();
const state = createTestState({ file: import.meta.path, config: shared.config });
afterEach(() => {
  expect(shared.config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("SECOND_TEST_CLEANUP_VERIFIED");
});
afterAll(() => {
  expect(shared.config.value).toBe("original-config");
  shared.completedFiles += 1;
  expect(shared.completedFiles).toBe(2);
  console.log("SECOND_FILE_CLEANUP_VERIFIED");
});
test("second file registers hooks even though the helper module is cached", () => {
  expect(shared.completedFiles).toBe(1);
  expect(shared.config.value).toBe("original-config");
  state.setConfig("value", "second-test-config");
  state.setEnv(existingKey, "second-test-env");
  state.setEnv(absentKey, "second-test-created-env");
});
`,
  ]);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("FIRST_FILE_CLEANUP_VERIFIED");
  expect(child.output).toContain("SECOND_TEST_CLEANUP_VERIFIED");
  expect(child.output).toContain("SECOND_FILE_CLEANUP_VERIFIED");
  expect(child.output).toContain("2 pass");
});

test("restoring fixtures clear writes from later teardown hooks before the next setup", () => {
  const child = runLifecycleFixture(`
const config = { value: "original-config" };
const state = createTestState({ file: import.meta.path, config });
state.setEnv(existingKey, "file-env");
state.setConfig("value", "file-config");
let completed = 0;
beforeEach(() => {
  expect(config.value).toBe("file-config");
  expect(process.env[existingKey]).toBe("file-env");
  expect(process.env[absentKey]).toBeUndefined();
  state.setConfig("value", "setup-config");
  state.setEnv(existingKey, "setup-env");
});
afterEach(() => {
  state.setConfig("value", "late-teardown");
  state.setEnv(existingKey, "late-teardown");
  state.setEnv(absentKey, "late-created");
  completed += 1;
});
afterAll(() => {
  expect(completed).toBe(3);
  expect(config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("HOOK_ORDER_CLEANUP_VERIFIED");
});
for (const name of ["first", "second", "third"]) {
  test(name, () => {
    expect(config.value).toBe("setup-config");
    expect(process.env[existingKey]).toBe("setup-env");
    state.setConfig("value", "test-config");
  });
}
`);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("HOOK_ORDER_CLEANUP_VERIFIED");
});

test("restoring fixtures scope nested suite setup and teardown writes", () => {
  const child = runLifecycleFixture(`
const config = { value: "original-config" };
const state = createTestState({ file: import.meta.path, config });
state.setConfig("value", "file-config");
state.setEnv(existingKey, "file-env");
afterEach(() => state.setEnv(absentKey, "outer-late-teardown"));
test("preceding suite", () => {
  state.setConfig("value", "preceding-test");
});
describe("nested suite", () => {
  state.beforeAll(() => {
    expect(process.env[absentKey]).toBeUndefined();
    state.setConfig("value", "suite-config");
    state.setEnv(existingKey, "suite-env");
  });
  state.beforeAll(() => {
    state.setConfig("value", "suite-config");
    state.setEnv(existingKey, "suite-env");
  });
  beforeEach(() => {
    expect(config.value).toBe("suite-config");
    expect(process.env[existingKey]).toBe("suite-env");
    expect(process.env[absentKey]).toBeUndefined();
    state.setConfig("value", "nested-setup");
    state.setEnv(existingKey, "nested-setup");
  });
  afterEach(() => {
    state.setConfig("value", "nested-teardown");
    state.setEnv(existingKey, "nested-teardown");
  });
  for (const name of ["first nested", "second nested"]) {
    test(name, () => {
      expect(config.value).toBe("nested-setup");
      expect(process.env[existingKey]).toBe("nested-setup");
      state.setConfig("value", "nested-test");
    });
  }
});
describe("following sibling suite", () => {
  test("retains file defaults after the nested suite ends", () => {
    expect(config.value).toBe("file-config");
    expect(process.env[existingKey]).toBe("file-env");
    expect(process.env[absentKey]).toBeUndefined();
    console.log("SIBLING_DEFAULTS_VERIFIED");
  });
});
afterAll(() => {
  expect(config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("NESTED_HOOK_CLEANUP_VERIFIED");
});
`);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("NESTED_HOOK_CLEANUP_VERIFIED");
  expect(child.output).toContain("SIBLING_DEFAULTS_VERIFIED");
});

test("closed fixtures reject final teardown writes before another file runs", () => {
  const child = runLifecycleFixture([
    `
const config = shared.config;
const state = createTestState({ file: import.meta.path, config });
state.setConfig("value", "file-config");
state.setEnv(existingKey, "file-env");
state.beforeAll(() => {
  state.setConfig("value", "suite-config");
  state.setEnv(existingKey, "suite-env");
});
test("top-level suite defaults", () => {
  expect(config.value).toBe("suite-config");
  expect(process.env[existingKey]).toBe("suite-env");
});
afterAll(() => {
  const mutations = [
    () => state.setEnv(existingKey, "late-env"),
    () => state.setConfig("value", "late-config"),
    () => state.deleteEnv(existingKey),
    () => state.deleteConfig("value"),
    () => state.patchConfig({ value: "late-patch" }),
    () => state.patchConfig({}),
    () => state.setEnvIfAbsent(existingKey, "late-default"),
  ];
  for (const mutate of mutations) {
    expect(mutate).toThrow("is closed. Move the mutation into a test/beforeEach.");
  }
  expect(config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  console.log("CLOSED_FIXTURE_VERIFIED");
});
`,
    `
test("next file sees the originals", () => {
  expect(shared.config.value).toBe("original-config");
  expect(process.env[existingKey]).toBe("original-env");
  expect(process.env[absentKey]).toBeUndefined();
  console.log("NEXT_FILE_ORIGINALS_VERIFIED");
});
`,
  ]);
  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("CLOSED_FIXTURE_VERIFIED");
  expect(child.output).toContain("NEXT_FILE_ORIGINALS_VERIFIED");
});

test("one fixture restores distinct configuration owners and shared views by object identity", () => {
  const child = runLifecycleFixture(`
const key = Symbol("shared-key");
const first: { value: string; [key: string | symbol]: string } = {
  value: "first-original", [key]: "first-symbol", 0: "numeric-original",
};
const second = { value: "second-original", [key]: "second-symbol" };
const originalFirst = Object.getOwnPropertyDescriptors(first);
const originalSecond = Object.getOwnPropertyDescriptors(second);
const state = createTestState({ file: import.meta.path, config: first });
const other = state.forConfig(second);
const same = state.forConfig(first);
state.setConfig("value", "first-file");
other.setConfig("value", "second-file");
state.beforeAll(() => {
  same.setConfig("value", "first-suite");
  other.setConfig("value", "second-suite");
});
afterEach(() => {
  expect(first.value).toBe("first-suite");
  expect(second.value).toBe("second-suite");
  expect(first[key]).toBe("first-symbol");
  expect(first[0]).toBe("numeric-original");
  expect(second[key]).toBe("second-symbol");
});
afterAll(() => {
  expect(Object.getOwnPropertyDescriptors(first)).toEqual(originalFirst);
  expect(Object.getOwnPropertyDescriptors(second)).toEqual(originalSecond);
  expect(() => other.setConfig("value", "late")).toThrow("closed");
  console.log("MULTIPLE_CONFIGS_RESTORED");
});
test.each(["one", "two"])("independent originals survive repeated writes: %s", (value) => {
  state.setConfig("value", value);
  state.setConfig(0, "numeric-write");
  same.setConfig("0", "string-write");
  same.patchConfig({ value: "same-owner", [key]: "first-changed" });
  other.patchConfig({ value, [key]: "second-changed" });
  other.deleteConfig("value");
  other.setConfig("value", "second-recreated");
  expect(first.value).toBe("same-owner");
  expect(second.value).toBe("second-recreated");
});
`);
  expect(child.output).toContain("MULTIPLE_CONFIGS_RESTORED");
  expect(child.exitCode).toBe(0);
});

test("an environment write guard checks every fixture write and never a restore", () => {
  const child = runLifecycleFixture(`
const parsed = { now: false };
guardEnvWrites((key) => {
  if (parsed.now && key === existingKey) {
    throw new Error(\`WRITE_AFTER_PARSE:\${key}\`);
  }
});
const state = createTestState({ file: import.meta.path, config: {} });
state.setEnv(existingKey, "file-value");
parsed.now = true;
afterAll(() => {
  expect(process.env[existingKey]).toBe("original-env");
  console.log("GUARDED_RESTORE_VERIFIED");
});
test("each write path consults the guard", () => {
  expect(() => state.setEnv(existingKey, "late")).toThrow(\`WRITE_AFTER_PARSE:\${existingKey}\`);
  expect(() => state.setEnvIfAbsent(existingKey, "late")).toThrow(\`WRITE_AFTER_PARSE:\${existingKey}\`);
  expect(() => state.deleteEnv(existingKey)).toThrow(\`WRITE_AFTER_PARSE:\${existingKey}\`);
  // \`Bun.env\` is \`process.env\`, so both reach the guard as configuration targets.
  for (const environment of [process.env, Bun.env]) {
    const target = state.forConfig(environment);
    expect(() => target.setConfig(existingKey, "late")).toThrow(\`WRITE_AFTER_PARSE:\${existingKey}\`);
    expect(() => target.deleteConfig(existingKey)).toThrow(\`WRITE_AFTER_PARSE:\${existingKey}\`);
    expect(() => target.patchConfig({ [existingKey]: "late" })).toThrow(\`WRITE_AFTER_PARSE:\${existingKey}\`);
  }
  const other = { [existingKey]: "own" };
  state.forConfig(other).setConfig(existingKey, "unguarded");
  expect(other[existingKey]).toBe("unguarded");
  state.setEnv(absentKey, "unguarded");
  expect(process.env[existingKey]).toBe("file-value");
  expect(process.env[absentKey]).toBe("unguarded");
});
test("a second guard is refused", () => {
  expect(() => guardEnvWrites(() => undefined)).toThrow("Register one environment write guard per process");
});
`);

  expect(child.output).toContain("GUARDED_RESTORE_VERIFIED");
  expect(child.exitCode).toBe(0);
});

test("a scope whose run outlives its test leaves the next one its configuration", () => {
  const child = runLifecycleFixture(`
const config = { mode: "original" };
const other = { status: "closed" };
const ended = Promise.withResolvers();
let outliving;
test("holds as long as the test runs", () => {
  outliving = withTestConfig(config, async (outer) => {
    outer.setConfig("mode", "outer");
    outer.forConfig(other).setConfig("status", "open");
    await withTestConfig(config, async (inner) => {
      inner.setConfig("mode", "inner");
      await ended.promise;
    });
    outer.setConfig("mode", "late");
  }).catch((error) => error);
  expect([config.mode, other.status]).toEqual(["inner", "open"]);
});
test("the next one", async () => {
  expect([config.mode, other.status]).toEqual(["original", "closed"]);
  config.mode = "of the next test";
  ended.resolve();
  expect(String(await outliving)).toContain("its scope closed");
  expect(config.mode).toBe("of the next test");
});
`);

  expect(child.exitCode, child.output).toBe(0);
  expect(child.output).toContain("2 pass");
});

test("a time limit closes the scopes of its test before the fixture restores", () => {
  const child = runLifecycleFixture(`
const config = { mode: "original" };
const state = createTestState({ file: import.meta.path, config });
const ended = Promise.withResolvers();
let outliving;
test("runs into its limit", async () => {
  state.setConfig("mode", "of the test");
  outliving = withTestConfig(config, async (scope) => {
    scope.setConfig("mode", "scoped");
    await ended.promise;
  });
  await outliving;
}, 50);
test("the next one", async () => {
  expect(config.mode).toBe("original");
  state.setConfig("mode", "of the next test");
  ended.resolve();
  await outliving;
  expect(config.mode).toBe("of the next test");
  console.log("LATE_SCOPE_VERIFIED");
});
`);

  expect(child.output).toContain("LATE_SCOPE_VERIFIED");
  expect(child.output).toContain("1 pass");
});

test("a scope restores the other objects it wrote to as well", async () => {
  const config = { mode: "original" };
  const other = { status: "closed" };
  const seen = await withTestConfig(config, async (scope) => {
    scope.setConfig("mode", "scoped");
    scope.forConfig(other).setConfig("status", "open");
    scope.forConfig(other).setConfig("status", "busy");
    return [config.mode, other.status];
  });
  expect(seen).toEqual(["scoped", "busy"]);
  expect([config.mode, other.status]).toEqual(["original", "closed"]);
});

test("scoped configuration is restored after success and failure, innermost first", async () => {
  const config: { mode: string; limit?: number } = { mode: "original" };
  const seen = await withTestConfig(config, async (outer) => {
    outer.setConfig("mode", "outer");
    outer.setConfig("limit", 1);
    const failure = await withTestConfig(config, async (inner) => {
      inner.setConfig("mode", "first");
      inner.setConfig("mode", "second");
      throw new TypeError("stopped");
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    return { ...config };
  });
  expect(seen).toEqual({ mode: "outer", limit: 1 });
  expect(config).toEqual({ mode: "original" });
  expect(Object.hasOwn(config, "limit")).toBe(false);
});

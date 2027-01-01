import { expect, test } from "bun:test";
import path from "node:path";

import config from "../../oxlint.config.ts";
import { lintRuleAcrossFiles, lintSingleRule } from "./lint-single-rule.ts";

const plugin = "bun-test-hygiene";
const rule = "require-module-mock-reset";

test("reports the first test without a named reset", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, mock, test } from "bun:test";',
        "const dependency = mock(() => 1);",
        "beforeEach(() => mock.restore());",
        'test("uncovered", () => {});',
        'test("also uncovered", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([4]);
});

test("accepts a named reset and default reinstallation", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { afterEach as cleanup, mock as mockFn, test } from "bun:test";',
        "const dependency = mockFn(() => 1);",
        "cleanup(() => {",
        "  dependency.mockReset();",
        "  dependency.mockImplementation(() => 1);",
        "});",
        'test("covered", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("reports reset alone for a mock with a default implementation", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, mock, test } from "bun:test";',
        "const dependency = mock(() => 1);",
        "beforeEach(() => {",
        "  dependency.mockReset();",
        "});",
        'test("covered", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([6]);
});

test("accepts clear when nothing overrides the implementation", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, mock, test } from "bun:test";',
        "const dependency = mock(() => 1);",
        "beforeEach(() => dependency.mockClear());",
        'test("covered", () => dependency());',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("reports clear when a test overrides the implementation", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, mock, test } from "bun:test";',
        "const dependency = mock(() => 1);",
        "beforeEach(() => dependency.mockClear());",
        'test("uncovered", () => dependency.mockReturnValue(2));',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([4]);
});

test("reports a sibling describe not covered by another describe reset", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, describe, mock, test } from "bun:test";',
        "const dependency = mock();",
        'describe("covered", () => {',
        "  beforeEach(() => dependency.mockReset());",
        '  test("first", () => {});',
        "});",
        'describe("sibling", () => {',
        '  test("reported", () => {});',
        "});",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([8]);
});

test("inherits a parent describe reset in a nested describe", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, describe, mock, test } from "bun:test";',
        "const dependency = mock();",
        'describe("parent", () => {',
        "  beforeEach(() => dependency.mockReset());",
        '  describe("nested", () => {',
        '    test("covered", () => {});',
        "  });",
        "});",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("reports a module-scope spy", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, mock, spyOn, test } from "bun:test";',
        'spyOn(console, "log");',
        "beforeEach(() => mock.clearAllMocks());",
        'test("uncovered", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([2]);
});

test("accepts a spy created in beforeEach and restored in afterEach", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { afterEach, beforeEach, mock, spyOn, test } from "bun:test";',
        'beforeEach(() => spyOn(console, "log"));',
        "afterEach(() => mock.restore());",
        'test("covered", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("reports a spy when restore is in beforeEach", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { beforeEach, mock, spyOn, test } from "bun:test";',
        'beforeEach(() => spyOn(console, "log"));',
        "beforeEach(() => mock.restore());",
        'test("uncovered", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([2]);
});

test("reports a spy created in a test that nothing restores", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { spyOn, test } from "bun:test";',
        'test("leaks", () => spyOn(console, "log"));',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([2]);
});

test("accepts a spy created in a test and restored in afterEach", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { afterEach, mock, spyOn, test } from "bun:test";',
        "afterEach(() => mock.restore());",
        'test("restored", () => spyOn(console, "log"));',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("accepts a test that restores its own spy in finally", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { spyOn, test } from "bun:test";',
        'test("restores", () => {',
        '  const log = spyOn(console, "log").mockImplementation(() => {});',
        "  try {",
        "    console.log(1);",
        "  } finally {",
        "    log.mockRestore();",
        "  }",
        "});",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("reports a test whose own restore skips failures or another spy", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { spyOn, test } from "bun:test";',
        'test("restores only on success", () => {',
        '  const log = spyOn(console, "log");',
        "  log.mockRestore();",
        "});",
        'test("restores another spy", () => {',
        '  const warn = spyOn(console, "warn");',
        '  const log = spyOn(console, "log");',
        "  try {",
        "    console.log(1);",
        "  } finally {",
        "    log.mockRestore();",
        "  }",
        "});",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([3, 7]);
});

test("reports a reset and a reinstall split across two hooks", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { afterEach, beforeEach, mock, test } from "bun:test";',
        "const dependency = mock(() => 1);",
        "beforeEach(() => dependency.mockReset());",
        "afterEach(() => dependency.mockImplementation(() => 1));",
        'test("starts without its default", () => {});',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([5]);
});

test("inherits a parent describe afterEach for a nested spy", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { afterEach, beforeEach, describe, mock, spyOn, test } from "bun:test";',
        'describe("parent", () => {',
        "  afterEach(() => mock.restore());",
        '  describe("nested", () => {',
        '    beforeEach(() => spyOn(console, "log"));',
        '    test("covered", () => {});',
        "  });",
        "});",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("ignores mocks created inside tests and helper callbacks", async () => {
  expect(
    await lintSingleRule(
      rule,
      [
        'import { mock, test } from "bun:test";',
        "const makeMock = () => mock();",
        'test("local", () => { mock(); });',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("reports screen bound from Testing Library by import or dynamic import", async () => {
  expect(
    await lintSingleRule(
      "no-global-testing-library-screen",
      [
        'import { render, screen } from "@testing-library/react";',
        'const { screen: other } = await import("@testing-library/dom");',
        'const { render: r } = await import("@testing-library/react");',
        'const { screen: unrelated } = await import("./local");',
        'import type { screen as ScreenType } from "@testing-library/react";',
        "void [render, screen, other, r, unrelated];",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([1, 2]);
});

test("resolves Testing Library screen through namespace bindings and aliases", async () => {
  expect(
    await lintSingleRule(
      "no-global-testing-library-screen",
      [
        'import * as rtl from "@testing-library/react";',
        "const library = rtl;",
        'rtl.screen.getByRole("button");',
        'library["screen"].getByText("name");',
        "const {screen: bound} = library;",
        "function local(rtl) { return rtl.screen; }",
        'const dynamic = await import("@testing-library/dom");',
        "dynamic.screen;",
        "rtl.render(null).screen;",
        'let query; ({screen: query} = await import("@testing-library/react"));',
        'const screen = "render"; const {[screen]: render} = rtl;',
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([3, 4, 5, 8, 10]);
});

test("accepts queries through the render result and a screen bound elsewhere", async () => {
  expect(
    await lintSingleRule(
      "no-global-testing-library-screen",
      [
        'import { render, within } from "@testing-library/react";',
        'import { screen } from "./local-screen";',
        "const view = render(null);",
        "void [view.getByRole, within(view.container), screen];",
      ].join("\n"),
      { plugin },
    ),
  ).toEqual([]);
});

test("strict no-disabled-tests rejects skips, todos, skipIf, and reason comments", async () => {
  expect(
    await lintSingleRule(
      "no-disabled-tests",
      [
        'import { describe, it, test, xdescribe, xit } from "bun:test";',
        "// reason: temporarily disabled",
        'test.skip("reasoned skip", () => {});',
        'test.todo("todo");',
        'describe.skipIf(true)("conditional skip", () => {});',
        'it.todoIf(true)("conditional todo", () => {});',
        'xit("xit", () => {});',
        'xdescribe("xdescribe", () => {});',
        "if (process.env.CI) {",
        '  describe.skip("branch skip", () => {});',
        "}",
        'test("active", () => {});',
      ].join("\n"),
      { plugin, ruleOptions: { strict: true } },
    ),
  ).toEqual([3, 4, 5, 6, 7, 8, 10]);
});

test("strict no-disabled-tests with allowDescribeEnvGate allows only env-gated describe skips", async () => {
  expect(
    await lintSingleRule(
      "no-disabled-tests",
      [
        'import { describe, test } from "bun:test";',
        'const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";',
        'const otherFlag = process.env["OTHER_FLAG"] === "true";',
        'describe.skipIf(!runPostgresTests)("allowed skipIf", () => {});',
        "if (!runPostgresTests) {",
        '  describe.skip("allowed branch skip", () => {});',
        "}",
        'test.skipIf(!runPostgresTests)("disallowed test skipIf", () => {});',
        "if (!otherFlag) {",
        '  describe.skip("disallowed other-flag skip", () => {});',
        "}",
        'test.todo("disallowed todo");',
      ].join("\n"),
      {
        plugin,
        ruleOptions: {
          strict: true,
          allowDescribeEnvGate: "STELLA_RUN_POSTGRES_TESTS",
        },
      },
    ),
  ).toEqual([8, 10, 12]);
});

test("every security suite is linted with the strict no-disabled-tests rule", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const matches = (patterns: readonly string[] | undefined, file: string) =>
    (patterns ?? []).some((pattern) => new Bun.Glob(pattern).match(file));
  const suites = await Array.fromAsync(
    new Bun.Glob("apps/api/src/tests/security/**/*.test.ts").scan({
      cwd: root,
    }),
  );
  expect(suites.length).toBeGreaterThan(0);
  // The last override that names a file and sets the rule decides.
  const optionsOf = (file: string) =>
    config.overrides
      .flatMap((override) => {
        const excluded =
          "excludeFiles" in override ? override.excludeFiles : undefined;
        return matches(override.files, file) && !matches(excluded, file)
          ? Object.entries(override.rules ?? {})
          : [];
      })
      .findLast(([name]) => name === "bun-test-hygiene/no-disabled-tests")
      ?.at(1);
  const strict = ["error", { strict: true }];
  const gated = [
    "error",
    { strict: true, allowDescribeEnvGate: "STELLA_RUN_POSTGRES_TESTS" },
  ];
  // Only a suite that needs a real Postgres may wait for its environment.
  const needsPostgres = (file: string) =>
    file.endsWith(".postgres.test.ts") ||
    file === "apps/api/src/tests/security/table-policy-settings.test.ts";
  expect(
    suites.filter(
      (file) =>
        !Bun.deepEquals(optionsOf(file), needsPostgres(file) ? gated : strict),
    ),
  ).toEqual([]);
});

test("titles belong to one file when a visitor is reused", async () => {
  const title = 'test("same title", () => {});';
  const single = `import { test } from "bun:test";\n${title}`;
  expect(
    await lintRuleAcrossFiles(
      "no-identical-title",
      {
        "a.test.ts": single,
        "b.test.ts": `${single}\n${title}`,
      },
      { plugin },
    ),
  ).toEqual({ "a.test.ts": [], "b.test.ts": [3] });
});

import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const SOURCE = [
  'import { asTestRaw } from "@/api/tests/helpers/test-tool-set";',
  'import type { TestToolSet } from "@/api/tests/helpers/test-tool-set";',
  'import { mintAuthProviderId } from "../tests/helpers/auth-provider-id";',
  'const pending = import("@/api/tests/fixture-provenance");',
  'export * from "@/api/tests/setup-env";',
  'import { createSafeId } from "@/api/lib/branded-types";',
  'import { notTests } from "@/api/lib/tests";',
].join("\n");

test("rejects every load of a module under the tests tree, types included", async () => {
  expect(
    await lintSingleRule("no-test-support-import", SOURCE, {
      cwd: "scratch",
      sourcePath: "apps/api/src/lib/planted.ts",
    }),
  ).toEqual([1, 2, 3, 4, 5]);
});

test("accepts application imports, including look-alike paths outside the tests tree", async () => {
  expect(
    await lintSingleRule(
      "no-test-support-import",
      [
        'import { createSafeId } from "@/api/lib/branded-types";',
        'import { notTests } from "@/api/lib/tests";',
        'import { latestTestRun } from "@/api/lib/test-runs";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "apps/api/src/lib/planted.ts" },
    ),
  ).toEqual([]);
});

test("rejects a package module loading any test source", async () => {
  expect(
    await lintSingleRule(
      "no-test-support-import",
      [
        'import { planted } from "./planted.test";',
        'import { fixture } from "../test/fixtures";',
        'import { helper } from "./__tests__/helper";',
        'import type { Seed } from "./tests/helpers/seed";',
        'import { spec } from "./planted.spec.ts";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "packages/scripts/src/planted.ts" },
    ),
  ).toEqual([1, 2, 3, 4, 5]);
});

test("accepts packages and modules whose names only mention tests", async () => {
  expect(
    await lintSingleRule(
      "no-test-support-import",
      [
        'import { createTestClock } from "@stll/test-kit";',
        'import { latestTestRun } from "./test-runs";',
        'import { contest } from "./contest";',
        'import { expect } from "@playwright/test";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "packages/scripts/src/planted.ts" },
    ),
  ).toEqual([]);
});

test("rejects a test directory's index named by its path", async () => {
  expect(
    await lintSingleRule(
      "no-test-support-import",
      [
        'import { seed } from "./tests/index.ts";',
        'import { helper } from "../__tests__/index";',
        'import { fixture } from "@/api/tests/index";',
        'export * from "./test/index.js";',
      ].join("\n"),
      { cwd: "scratch", sourcePath: "apps/api/src/lib/planted.ts" },
    ),
  ).toEqual([1, 2, 3, 4]);
});

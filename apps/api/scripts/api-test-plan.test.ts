import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  listApiTestPaths,
  planApiTestBatches,
  readApiTestSourceIndex,
} from "./api-test-plan";
import { TEST_BATCH_KIND } from "./test-batch-plan";

test("selected plans do not read unrelated discovered tests", async () => {
  const apiRoot = mkdtempSync(path.join(tmpdir(), "api-test-plan-"));
  const selectedPath = "src/selected.test.ts";
  const unrelatedPath = "src/unrelated.test.ts";
  try {
    mkdirSync(path.join(apiRoot, "src"));
    await Bun.write(
      path.join(apiRoot, selectedPath),
      'test("selected", () => {});',
    );
    await Bun.write(
      path.join(apiRoot, unrelatedPath),
      'test("unrelated", () => {});',
    );
    expect(listApiTestPaths(apiRoot)).toContain(unrelatedPath);

    const sourceIndex = await readApiTestSourceIndex(apiRoot, [selectedPath], {
      discovery: "additional-only",
    });
    expect(sourceIndex.testPaths).toEqual([selectedPath]);

    const groups = await planApiTestBatches({
      apiRoot,
      propertyOnly: false,
      testPaths: [selectedPath],
    });

    expect(
      groups.find(({ kind }) => kind === TEST_BATCH_KIND.regular)?.testBatches,
    ).toEqual([[selectedPath]]);
  } finally {
    rmSync(apiRoot, { force: true, recursive: true });
  }
});

test("selected workflow plans follow runtime fixture imports to the shared test database", async () => {
  const apiRoot = mkdtempSync(path.join(tmpdir(), "api-test-fixture-plan-"));
  const workflow = "src/tests/workflows/edit.test.ts";
  const pure = "src/tests/workflows/display.test.ts";
  try {
    mkdirSync(path.join(apiRoot, "src/tests/helpers"), { recursive: true });
    mkdirSync(path.join(apiRoot, "src/tests/workflows"));
    await Bun.write(
      path.join(apiRoot, "src/tests/helpers/fixture.ts"),
      'import { getRlsFixture } from "@/api/tests/security/rls-fixture"; export const setup = getRlsFixture;',
    );
    await Bun.write(
      path.join(apiRoot, "src/tests/helpers/edit.ts"),
      'import { setup } from "./fixture"; export const edit = () => setup();',
    );
    await Bun.write(
      path.join(apiRoot, workflow),
      'import { edit } from "@/api/tests/helpers/edit"; test("edits", edit);',
    );
    await Bun.write(
      path.join(apiRoot, pure),
      'import type { edit } from "../helpers/edit"; import { type setup } from "../helpers/fixture"; test("renders", () => {});',
    );
    const groups = await planApiTestBatches({
      apiRoot,
      propertyOnly: false,
      testPaths: [workflow, pure],
    });
    expect(
      groups.find(({ kind }) => kind === TEST_BATCH_KIND.db)?.testBatches,
    ).toEqual([[workflow]]);
    expect(
      groups.find(({ kind }) => kind === TEST_BATCH_KIND.regular)?.testBatches,
    ).toEqual([[pure]]);
  } finally {
    rmSync(apiRoot, { force: true, recursive: true });
  }
});

test("only fixtures that boot PGlite pass a database requirement to workflow tests", async () => {
  const mockContext = "src/handlers/legal-list-feature-access.test.ts";
  const fill = "src/tests/workflows/templates.fill.test.ts";
  const corpus =
    "src/lib/legal-search/corpus-index-projection-late-publication-ranked.contract.test.ts";
  const { tests } = await readApiTestSourceIndex(
    path.resolve(import.meta.dir, ".."),
    [mockContext, fill, corpus],
    { discovery: "additional-only" },
  );
  expect(tests[fill]?.dbBacked).toBe(true);
  expect(tests[corpus]?.dbBacked).toBe(true);
  expect(tests[mockContext]?.dbBacked).toBe(false);
});

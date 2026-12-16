import { expect, test } from "bun:test";
import path from "node:path";

import { API_TEST_PRELOADS } from "./test-preloads";

const apiRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(apiRoot, "../..");
// Two real tests that pass with or without the test environment, so only the
// guards can fail them.
const API_TEST = "src/lib/member-roles.test.ts";
const OTHER_API_TEST = "src/lib/pick-defined.test.ts";
const SCRIPT_TEST = "scripts/resource-usage.test.ts";

const runTests = async (cwd: string, args: readonly string[]) => {
  const child = Bun.spawn([process.execPath, "test", ...args], {
    cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
};

test("an API test started at the repository root fails and names its command", async () => {
  const { exitCode, output } = await runTests(repoRoot, [
    "--preload",
    `./apps/api/${API_TEST_PRELOADS.environment}`,
    `./apps/api/${API_TEST}`,
    `./apps/api/${OTHER_API_TEST}`,
  ]);
  expect(exitCode, output).not.toBe(0);
  expect(output).toContain(" 0 pass");
  expect(output).toContain(`bun run --cwd apps/api test ${API_TEST}`);
  expect(output).toContain(`bun run --cwd apps/api test ${OTHER_API_TEST}`);
});

test("an API test started without the test environment stops and names its command", async () => {
  const { exitCode, output } = await runTests(apiRoot, [`./${API_TEST}`]);
  expect(exitCode, output).toBe(1);
  expect(output).not.toMatch(/\d+ pass/u);
  expect(output).toContain(`bun run test ${API_TEST}`);
});

test("an API test that follows another test without the environment stops too", async () => {
  const { exitCode, output } = await runTests(apiRoot, [
    `./${SCRIPT_TEST}`,
    `./${API_TEST}`,
  ]);
  expect(exitCode, output).toBe(1);
  expect(output).toContain(`bun run test ${API_TEST}`);
});

test("an API test with its preloads passes", async () => {
  const { exitCode, output } = await runTests(apiRoot, [
    "--preload",
    API_TEST_PRELOADS.environment,
    `./${API_TEST}`,
  ]);
  expect(exitCode, output).toBe(0);
  expect(output).toContain(" 1 pass");
});

test.each([
  { start: "the repository root", cwd: repoRoot, file: `./apps/api/` },
  { start: "the package", cwd: apiRoot, file: "./" },
])("an API script test may start in $start", async ({ cwd, file }) => {
  const { exitCode, output } = await runTests(cwd, [`${file}${SCRIPT_TEST}`]);
  expect(exitCode, output).toBe(0);
});

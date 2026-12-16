import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { API_TEST_PRELOADS } from "./test-preloads";

const apiRoot = path.resolve(import.meta.dirname, "..");
// A run started at the repository root reads this bunfig, whose preload is the
// start guard: both are inputs of these tests.
const rootBunfig = path.join(import.meta.dirname, "../../../bunfig.toml");
const repoRoot = path.dirname(rootBunfig);
const startGuard = path.join(repoRoot, "scripts/api-test-start-guard.ts");
// Real tests that pass with or without the test environment, so only the
// guard can fail them.
const API_TEST = "src/lib/member-roles.test.ts";
const OTHER_API_TEST = "src/lib/pick-defined.test.ts";
const SCRIPT_TEST = "scripts/resource-usage.test.ts";

type RunTestsOptions = {
  cwd: string;
  args: readonly string[];
  env?: Record<string, string | undefined>;
};

const runTests = async ({ cwd, args, env = {} }: RunTestsOptions) => {
  const child = Bun.spawn([process.execPath, "test", ...args], {
    cwd,
    env: { ...process.env, ...env },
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
  const { exitCode, output } = await runTests({
    cwd: repoRoot,
    args: [
      "--preload",
      `./apps/api/${API_TEST_PRELOADS.environment}`,
      `./apps/api/${API_TEST}`,
      `./apps/api/${OTHER_API_TEST}`,
    ],
  });
  expect(exitCode, output).not.toBe(0);
  expect(output).toContain(" 0 pass");
  // Refused by the guard, not by another failure of the run.
  expect(output).toContain(`${startGuard}:`);
  expect(output).toContain(`bun run --cwd apps/api test ${API_TEST}`);
  expect(output).toContain(`bun run --cwd apps/api test ${OTHER_API_TEST}`);
});

test("an API script test may start at the repository root", async () => {
  const { exitCode, output } = await runTests({
    cwd: repoRoot,
    args: [`./apps/api/${SCRIPT_TEST}`],
  });
  expect(exitCode, output).toBe(0);
});

test.each([
  { start: "without the environment flag", flags: [] },
  {
    start: "with the environment flag",
    flags: ["--preload", API_TEST_PRELOADS.environment],
  },
])(
  "a run started in the package $start has the test environment before a test file loads",
  async ({ flags }) => {
    const directory = mkdtempSync(path.join(tmpdir(), "api-test-start-"));
    try {
      const file = path.join(directory, "environment.test.ts");
      // Read as the file loads: hooks and tests would see it too late.
      writeFileSync(
        file,
        `import { expect, test } from "bun:test";
const atLoad = {
  signIn: process.env.GOOGLE_AUTH_CLIENT_ID,
  model: process.env.MISTRAL_API_KEY,
};
test("environment", () => {
  expect(atLoad).toEqual({
    signIn: undefined,
    model: "stella-test-provider-credential-0",
  });
});`,
      );
      const { exitCode, output } = await runTests({
        cwd: apiRoot,
        args: [...flags, file],
        env: {
          GOOGLE_AUTH_CLIENT_ID: "inherited-client",
          MISTRAL_API_KEY: "inherited-key",
        },
      });
      expect(exitCode, output).toBe(0);
      expect(output).toContain(" 1 pass");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

import { beforeAll, beforeEach } from "bun:test";
import { writeSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import { envWritesAreGuarded } from "@stll/test-state/env-write-guard";

// bunfig.toml loads this into every `bun test` started in this package, but
// `setup-env.ts` comes by flag, after it: generators preload that module too.
// Registering the environment write guard is the last thing setup-env does, so
// a run without it has no test environment and stops before its first test.
// Tests under `scripts` may run without it.
const API_ROOT = path.resolve(import.meta.dirname, "../..");
const ENVIRONMENT_TEST_FILE = /^(?:src|evals)\/.*\.test\.tsx?$/u;

const requireTestEnvironment = () => {
  if (envWritesAreGuarded()) {
    return;
  }
  const test = repoRelativePath(API_ROOT, Bun.main);
  if (!ENVIRONMENT_TEST_FILE.test(test)) {
    return;
  }
  // Written synchronously: the process ends on the next line.
  writeSync(
    process.stderr.fd,
    `${test} was started without the test environment in src/tests/setup-env.ts. Run in apps/api: bun run test ${test}\n`,
  );
  process.exit(1);
};

// `beforeAll` runs once per process, also when the first file failed to load;
// `beforeEach` covers the files after it.
beforeAll(requireTestEnvironment);
beforeEach(requireTestEnvironment);

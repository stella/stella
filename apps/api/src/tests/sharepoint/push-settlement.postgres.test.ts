import { describe, expect, test } from "bun:test";

import { DEFAULT_TEST_SEED } from "@stll/test-policy";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "SharePoint update settlement",
  () => {
    // timeout: six Tear trials each create a fresh PostgreSQL matter and run ten multi-transaction actions.
    test("keeps the active claim and local draft across overlapping uploads", async () => {
      const trial = Bun.spawn(
        [
          process.execPath,
          "--bun",
          "tear",
          "test",
          "--host",
          "bun ./src/tests/sharepoint/push-settlement-model.ts",
          "--seed",
          String(DEFAULT_TEST_SEED),
          "--runs",
          "6",
        ],
        {
          cwd: `${import.meta.dir}/../../..`,
          env: process.env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 110_000,
        },
      );
      const [exitCode, output, errors] = await Promise.all([
        trial.exited,
        trial.stdout.text(),
        trial.stderr.text(),
      ]);
      expect(exitCode, `${output}\n${errors}`).toBe(0);
    }, 120_000);
  },
);

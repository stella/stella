import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { settledWithin } from "@stll/test-kit";

import { onlineMaintenanceExitCode } from "../db/online-migrations";
import { HAPPY_PATH_TIMEOUT_MS } from "../tests/test-timeouts";

test("the maintenance writer window and migration runner load without application environment", () => {
  const writerWindow = new URL(
    "../db/online-maintenance-writer-window.ts",
    import.meta.url,
  ).href;
  const migrationRunner = new URL("../db/online-migrations.ts", import.meta.url)
    .href;
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "--eval",
      `await import(${JSON.stringify(writerWindow)}); await import(${JSON.stringify(migrationRunner)});`,
    ],
    env: {},
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(new TextDecoder().decode(child.stderr)).toBe("");
  expect(child.exitCode).toBe(0);
});

test.each([
  ["disabled storage signal", { DB_LOAD_GATE_EBS_SIGNAL: "disabled" }],
  ["database URL override", { DATABASE_URL: "postgres://fixture/db" }],
  [
    "different metric target",
    { DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "other" },
  ],
] as const)(
  "the maintenance entrypoint rejects %s at configuration",
  async (_label, settings) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        fileURLToPath(
          new URL("drain-pending-online-units.ts", import.meta.url),
        ),
        "--maintenance-unit=corpus-projection-revision-space",
      ],
      env: {
        DB_HOST: "fixture-db.abcdefgh1234.eu-west-1.rds.amazonaws.com",
        DB_PORT: "5432",
        DB_NAME: "fixture",
        DB_USER: "fixture",
        DB_PASSWORD: "fixture",
        DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "fixture-db",
        AWS_REGION: "eu-west-1",
        ...settings,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [stdout, stderr, exit] = await settledWithin(
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
        {
          description: "maintenance configuration refusal",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        },
      );
      expect(exit).toBe(1);
      expect(stdout.trim()).toBe(
        JSON.stringify({
          event: "online.maintenance_terminal",
          type: "failed-step",
          step: "configuration",
        }),
      );
      expect(stderr).toContain("Selected maintenance requires");
    } finally {
      child.kill();
      await child.exited;
    }
  },
);

test("the drain exits 0 for a deferral and 1 only for a failed step", () => {
  expect(
    onlineMaintenanceExitCode({
      type: "deferred-busy",
      step: "baseline",
      reason: "writer-window-expired",
    }),
  ).toBe(0);
  expect(onlineMaintenanceExitCode({ type: "done", step: "receipt" })).toBe(0);
  expect(
    onlineMaintenanceExitCode({
      type: "failed-step",
      step: "baseline",
      cause: new Error("canceling statement due to user request"),
    }),
  ).toBe(1);
});

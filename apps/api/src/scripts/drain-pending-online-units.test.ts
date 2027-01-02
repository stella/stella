import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { settledWithin } from "@stll/test-kit";

import {
  describeMaintenanceDeferral,
  onlineMaintenanceExitCode,
} from "../db/online-migrations";
import { HAPPY_PATH_TIMEOUT_MS } from "../tests/test-timeouts";

test("the migration runner loads without application environment", () => {
  const migrationRunner = new URL("../db/online-migrations.ts", import.meta.url)
    .href;
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      "--eval",
      `await import(${JSON.stringify(migrationRunner)});`,
    ],
    env: {},
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(new TextDecoder().decode(child.stderr)).toBe("");
  expect(child.exitCode).toBe(0);
});

test.each(
  (["space-reclaim"] as const).flatMap((unit) =>
    (
      [
        ["disabled storage signal", { DB_LOAD_GATE_EBS_SIGNAL: "disabled" }],
        ["database URL override", { DATABASE_URL: "postgres://fixture/db" }],
        [
          "different metric target",
          { DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "other" },
        ],
      ] as const
    ).map(([label, settings]) => [unit, label, settings] as const),
  ),
)(
  "the %s maintenance entrypoint rejects %s at configuration",
  async (unit, _label, settings) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        fileURLToPath(
          new URL("drain-pending-online-units.ts", import.meta.url),
        ),
        `--maintenance-unit=${unit}`,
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

test("the maintenance run exits 0 when done, 75 when deferred and 1 when a step failed", () => {
  expect(onlineMaintenanceExitCode({ type: "done", step: "receipt" })).toBe(0);
  expect(
    onlineMaintenanceExitCode({
      type: "deferred-busy",
      step: "baseline",
      reason: "writer-window-expired",
      completed: [],
    }),
  ).toBe(75);
  expect(
    onlineMaintenanceExitCode({
      type: "deferred-busy",
      step: "baseline",
      reason: "lane-busy",
      retryAfterMs: 60_000,
      completed: [],
    }),
  ).toBe(75);
  expect(
    onlineMaintenanceExitCode({
      type: "failed-step",
      step: "baseline",
      cause: new Error("canceling statement due to user request"),
    }),
  ).toBe(1);
});

test("a deferral at the first step says nothing was changed", () => {
  expect(
    describeMaintenanceDeferral({
      step: "baseline",
      reason: "writer-window-expired",
      completed: [],
      retryAfterMs: 60_000,
    }),
  ).toBe(
    "deferred at baseline: writer-window-expired; nothing was changed; safe to dispatch again after 60000 ms",
  );
});

test("a deferral at a later step names the steps it completed", () => {
  expect(
    describeMaintenanceDeferral({
      step: "writer-window",
      reason: "sweep-not-paused",
      completed: ["baseline", "corpus_index_projection_revisions_pkey"],
      retryAfterMs: 60_000,
    }),
  ).toBe(
    "completed: baseline, corpus_index_projection_revisions_pkey; deferred at writer-window: sweep-not-paused; safe to dispatch again after 60000 ms",
  );
});

test("the help says what a deferred run reports and why it may be dispatched again", () => {
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      fileURLToPath(new URL("drain-pending-online-units.ts", import.meta.url)),
      "--help",
    ],
    env: {},
    stdout: "pipe",
    stderr: "pipe",
  });
  const help = new TextDecoder().decode(child.stdout);
  expect(child.exitCode).toBe(0);
  expect(help).toContain(
    "75  deferred: it prints the steps this run completed, or that nothing",
  );
  expect(help).toContain("skips an index that a previous run already rebuilt");
  expect(help).toContain("1   a step failed");
  expect(help).toContain("Maintenance units: space-reclaim.");
});

test.each(["0", "", "-5", "1.5", "12345678", "soon"])(
  "a drain told to end within %p seconds is refused before any configuration is read",
  (seconds) => {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--no-env-file",
        fileURLToPath(
          new URL("drain-pending-online-units.ts", import.meta.url),
        ),
        `--within-seconds=${seconds}`,
      ],
      env: {},
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(1);
    expect(new TextDecoder().decode(child.stderr)).toContain(
      "Usage: db:drain-pending-online [--maintenance-unit=<unit> | --within-seconds=<seconds>]",
    );
  },
);

test("an unknown maintenance unit is refused before any configuration is read", () => {
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--no-env-file",
      fileURLToPath(new URL("drain-pending-online-units.ts", import.meta.url)),
      "--maintenance-unit=space-reclaim-typo",
    ],
    env: {},
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(child.exitCode).toBe(1);
  expect(new TextDecoder().decode(child.stdout)).toBe("");
  expect(new TextDecoder().decode(child.stderr)).toContain(
    'Unknown maintenance unit "space-reclaim-typo"',
  );
});

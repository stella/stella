import { expect, test } from "bun:test";

import { waitForTestPostgres } from "./postgres-readiness";

const fixture = () => {
  let time = 0;
  return {
    step: "Postgres fixture",
    intervalMs: 1000,
    now: () => time,
    sleep: async (milliseconds: number) => {
      time += milliseconds;
    },
  };
};

test("a slow Postgres entrypoint can advance through several stall windows", async () => {
  const clock = fixture();
  const result = await waitForTestPostgres({
    ...clock,
    ready: () => clock.now() >= 350_000,
    status: () => (clock.now() < 90_000 ? "created" : "running"),
    logTail: () => `initializing ${String(Math.floor(clock.now() / 100_000))}`,
  });
  expect(result).toBeUndefined();
  expect(clock.now()).toBe(350_000);
});

test("repeated Postgres probes do not count as progress", async () => {
  const clock = fixture();
  const result = await waitForTestPostgres({
    ...clock,
    ready: () => false,
    status: () => "running",
    logTail: () =>
      `2026-01-01T00:00:00.${String(clock.now())}Z starting recovery\n${String(clock.now())} FATAL: database system is starting up`,
  });
  expect(result).toContain(
    "Postgres fixture stalled for 120s (running). Last output: 120000 FATAL: database system is starting up",
  );
  expect(clock.now()).toBe(120_000);
});

test("a stopped Postgres fixture reports its final log without sleeping", async () => {
  const clock = fixture();
  const result = await waitForTestPostgres({
    ...clock,
    ready: () => false,
    status: () => "exited",
    logTail: () => "could not initialize",
  });
  expect(result).toContain(
    "stopped before accepting connections (exited). Last output: could not initialize",
  );
  expect(clock.now()).toBe(0);
});

test("failed container inspection preserves the Docker diagnostic", async () => {
  const clock = fixture();
  const result = await waitForTestPostgres({
    ...clock,
    ready: () => false,
    status: () => ({ error: "No such container" }),
    logTail: () => "",
  });
  expect(result).toContain(
    "Postgres fixture status check failed: No such container",
  );
  expect(clock.now()).toBe(0);
});

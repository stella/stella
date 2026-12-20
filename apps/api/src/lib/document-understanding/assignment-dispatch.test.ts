import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { executedRows } from "@/api/lib/db/executed-rows";
import {
  activeAssignment,
  assignmentDispatch,
  waitForAssignedReading,
} from "@/api/lib/document-understanding/assignment-dispatch";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

const login = "fixture_reader";
const generation = "00000000-0000-4000-8000-000000000001";
const settings = { claimMode: "direct", assignmentKey: "fixture" } as const;

test("dispatch requires an explicit operation, reader and generation", () => {
  for (const operation of ["prepare", "publish"] as const) {
    const argv = [`--${operation}-assigned`, login, generation];
    expect(assignmentDispatch({ ...settings, argv })).toEqual({
      operation,
      target: { login, generation },
    });
    expect(() =>
      assignmentDispatch({ ...settings, argv, claimMode: "leased" }),
    ).toThrow("Expected a reader operation");
    expect(() =>
      assignmentDispatch({ ...settings, argv, assignmentKey: undefined }),
    ).toThrow("Expected a dispatcher operation");
    for (const invalid of [
      argv.slice(0, 1),
      argv.slice(0, 2),
      [...argv, "--publish-assigned"],
      [`--${operation}-assigned`, login, ""],
      ["--other", login, generation],
    ]) {
      expect(() => assignmentDispatch({ ...settings, argv: invalid })).toThrow(
        "Expected a dispatcher operation",
      );
    }
  }
  expect(() => assignmentDispatch({ ...settings, argv: [] })).toThrow(
    "An assignment key requires a dispatcher operation",
  );
  expect(
    assignmentDispatch({ ...settings, argv: [], assignmentKey: undefined }),
  ).toBeUndefined();
});

test("readers require their own generation and cannot enter queue mode", () => {
  const reader = { ...settings, claimMode: "leased" } as const;
  const argv = ["--read-assigned", generation];
  expect(assignmentDispatch({ ...reader, argv })).toEqual({
    operation: "read",
    generation,
  });
  for (const invalid of [
    [],
    ["--read-assigned"],
    ["--read-assigned", login],
    [...argv, login],
  ]) {
    expect(() => assignmentDispatch({ ...reader, argv: invalid })).toThrow(
      "Expected a reader operation",
    );
  }
  expect(() =>
    assignmentDispatch({ ...reader, argv, assignmentKey: undefined }),
  ).toThrow("Expected a reader operation");
  expect(() => assignmentDispatch({ ...settings, argv })).toThrow(
    "Expected a dispatcher operation",
  );
});

// timeout: the first PGlite schema initialization can exceed the default test budget.
test("only the current generation for the selected reader is eligible", async () => {
  const db = await getTestDb();
  try {
    const target = { login: "pg_database_owner", generation };
    const rows = executedRows(
      await db.execute(sql`
      SELECT l.label FROM (VALUES
        ('current', 'pg_database_owner'::regrole::oid, ${generation}::uuid, 0, 1),
        ('different reader', 'pg_monitor'::regrole::oid, ${generation}::uuid, 0, 1),
        ('replacement', 'pg_database_owner'::regrole::oid, '00000000-0000-4000-8000-000000000002'::uuid, 0, 1),
        ('expired', 'pg_database_owner'::regrole::oid, ${generation}::uuid, -1, 0),
        ('scheduled', 'pg_database_owner'::regrole::oid, ${generation}::uuid, 1, 2)
      ) AS fixture(label, worker_oid, lease_id, start_offset, end_offset)
      CROSS JOIN LATERAL (SELECT fixture.*,
        statement_timestamp() + start_offset * interval '1 minute' AS issued_at,
        statement_timestamp() + end_offset * interval '1 minute' AS expires_at
      ) l
      WHERE ${activeAssignment(target)}
    `),
    );
    expect(rows).toEqual([{ label: "current" }]);
  } finally {
    await releaseTestDb();
  }
}, 120_000);

test("publication polls stop on readiness, dismissal or budget exhaustion", async () => {
  for (const stop of ["ready", "inactive", "timeout"] as const) {
    const waits: number[] = [];
    let polls = 0;
    const result = await waitForAssignedReading(
      async () => {
        polls += 1;
        if (polls === 3 && stop === "inactive") {
          return undefined;
        }
        return { runId: "fixture", ready: polls === 3 && stop === "ready" };
      },
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(result).toEqual(
      stop === "ready" ? { status: stop, runId: "fixture" } : { status: stop },
    );
    expect(polls).toBe(stop === "timeout" ? 48 : 3);
    expect(waits).toEqual(Array.from({ length: polls - 1 }, () => 5000));
  }
});

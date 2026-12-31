import { Result } from "better-result";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { ExecutorSavepointError } from "@/api/lib/db/aggregate-lock";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import plannerSettings from "./planner-settings.json" with { type: "json" };
import { measureJobStatements, statementKind } from "./statement-measurement";

const scenario = "coverage fixture";

const fixture = () => {
  const calls: string[] = [];
  const session = {
    prepareQuery: (text: string) => ({
      getQuery: () => ({ sql: text, params: [] }),
      execute: async () => await Promise.resolve(calls.push(text)),
    }),
  };
  const database = asTestRaw<GatedTestDb>({
    _: { session },
    transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      // Planner setup, one SHOW per setting, then the owner version check.
      const responses = [
        [],
        ...Object.entries(plannerSettings).map(([name, value]) => [
          { [name]: value },
        ]),
        [{ version: 180_000 }],
      ];
      return await work({
        execute: async () => await Promise.resolve(responses.shift()),
      });
    },
  });
  return {
    calls,
    execute: async (text: string) => await session.prepareQuery(text).execute(),
    options: { database, label: scenario, overTimeAllowance: () => false },
  };
};

test.each([
  ["(SELECT 'a' AS generation) UNION ALL (SELECT 'b')", "plan"],
  ["/* walk */ ((WITH held AS (SELECT 1) SELECT * FROM held))", "plan"],
  ["SAVEPOINT a", "control"],
  ["ROLLBACK TO SAVEPOINT a", "control"],
] as const)("%s is a %s statement", (text, kind) => {
  expect(statementKind(text)).toBe(kind);
});

test.each(["", "(", "ROLLBACK", "VACUUM t"])(
  "%p has no query-perf measurement",
  (text) => {
    expect(() => statementKind(text)).toThrow("No query-perf measurement");
  },
);

test("savepoint controls execute in order without plan samples", async () => {
  const { calls, execute, options } = fixture();
  const controls = [
    "/* job */ SaVePoInT a",
    "ROLLBACK TO a",
    "RELEASE a",
    "SAVEPOINT b",
    "-- cleanup\nROLLBACK TO SAVEPOINT b",
    "RELEASE SAVEPOINT b",
  ];
  const measured = await measureJobStatements({
    ...options,
    run: async () => await Promise.all(controls.map(execute)),
  });
  expect(calls).toEqual(controls);
  expect(measured.executed).toEqual(
    controls.map((text) => ({ text, params: [] })),
  );
  expect(measured.statements).toEqual([]);
});

test("a measured Err rejects with the scenario and error tag", async () => {
  const { options } = fixture();
  const failure = new ExecutorSavepointError({
    message: "setup failed",
    phase: "setup",
    cause: null,
  });
  expect(
    await rejectionOf(
      measureJobStatements({
        ...options,
        run: async () => await Promise.resolve(Result.err(failure)),
      }),
    ),
  ).toEqual(
    expect.objectContaining({
      _tag: "Panic",
      message: expect.stringContaining(
        "coverage fixture: ExecutorSavepointError",
      ),
      cause: failure,
    }),
  );
});

test.each(["VACUUM fixture", "ROLLBACK"])(
  "unmeasured %s still panics when an optional read recovers",
  async (text) => {
    const { options, execute, calls } = fixture();
    expect(
      await rejectionOf(
        measureJobStatements({
          ...options,
          run: async () => {
            await Result.tryPromise(async () => await execute(text));
            return Result.ok("partial");
          },
        }),
      ),
    ).toMatchObject({
      _tag: "Panic",
      message: expect.stringContaining("No query-perf measurement for"),
    });
    expect(calls).toEqual([]);
  },
);

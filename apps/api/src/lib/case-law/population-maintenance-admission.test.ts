import { expect, mock, test } from "bun:test";

import { admitCaseLawPopulationMaintenance } from "./population-maintenance-admission";

test.each([
  { pending: 8193, expected: "stop" },
  { pending: 8192, expected: "normal" },
  { pending: 0, expected: "normal" },
])(
  "maintenance admission at $pending pending deltas is $expected",
  async ({ pending, expected }) => {
    const warn = mock(() => undefined);
    const verdict = await admitCaseLawPopulationMaintenance({
      warn,
      tableName: "case_law_decisions",
      clock: () => 0,
      verdict: { kind: "normal", signals: [] },
      query: async (statement, parameters) => {
        if (statement.includes("to_regclass")) {
          return [{ installed: true, calendar: true, bounded: false }];
        }
        expect(statement).toContain("max(id) - min(id) + 1");
        expect(statement).toContain("case_law_calendar_deltas");
        expect(parameters).toEqual([8193]);
        return [{ pending }];
      },
    });
    expect(warn).not.toHaveBeenCalled();
    expect(verdict.kind).toBe(expected);
    expect(verdict.signals).toContainEqual(
      expect.objectContaining({
        indicator: "population_backlog",
        kind: expected,
        value: pending,
      }),
    );
  },
);

test("an invalid function probe cannot enable direct reads", async () => {
  const verdict = await admitCaseLawPopulationMaintenance({
    warn: mock(() => undefined),
    tableName: "case_law_decisions",
    clock: () => -600_000,
    verdict: { kind: "normal", signals: [] },
    query: async (statement) =>
      statement.includes("to_regclass")
        ? [{ installed: true, calendar: true, bounded: null }]
        : [{ pending: 0 }],
  });
  expect(verdict.kind).toBe("unknown");
});

const failures = ["throw", "invalid", "count-throw", "count-invalid"];
test.each(failures)(
  "an unavailable backlog (%s) holds maintenance",
  async (failure) => {
    const warn = mock(() => undefined);
    const verdict = await admitCaseLawPopulationMaintenance({
      warn,
      tableName: "case_law_decisions",
      clock: () => failures.indexOf(failure) * 600_000,
      verdict: { kind: "normal", signals: [] },
      query: async (statement) => {
        if (failure.startsWith("count-") && statement.includes("to_regclass")) {
          return [{ installed: true, calendar: true, bounded: false }];
        }
        if (failure === "throw" || failure === "count-throw") {
          throw Object.assign(new TypeError("read failed"), { code: "42501" });
        }
        return [];
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "database_load_gate.indicators_unavailable",
      {
        failureCause: "population_backlog_unread",
        ...(failure.endsWith("throw") ? { sqlState: "42501" } : {}),
      },
    );
    expect(verdict.kind).toBe("unknown");
    expect(verdict.signals.at(0)?.value).toBeNull();
  },
);

test("before the calendar queue exists, only the population queue is read", async () => {
  const statements: string[] = [];
  const verdict = await admitCaseLawPopulationMaintenance({
    warn: mock(() => undefined),
    tableName: "case_law_decisions",
    clock: () => 0,
    verdict: { kind: "normal", signals: [] },
    query: async (statement) => {
      statements.push(statement);
      return statement.includes("to_regclass")
        ? [{ installed: true, calendar: false, bounded: false }]
        : [{ pending: 3 }];
    },
  });
  expect(verdict.kind).toBe("normal");
  expect(statements.at(1)).not.toContain("case_law_calendar_deltas");
});

test("a successful pre-migration absence preserves an injected stop verdict", async () => {
  const verdict = await admitCaseLawPopulationMaintenance({
    warn: mock(() => undefined),
    tableName: "case_law_decisions",
    clock: () => 0,
    verdict: { kind: "stop", signals: [] },
    query: async () => [{ installed: false, calendar: false }],
  });
  expect(verdict.kind).toBe("stop");
  expect(verdict.signals.at(0)?.kind).toBe("not_configured");
});

test.each([
  { tableName: "case_law_population_deltas", name: "population-fold" },
  { tableName: "case_law_decisions", name: "case-law-population-counts" },
  { tableName: "other_table", name: "other-repair" },
])(
  "$name can drain or seed independently of its backlog",
  async ({ tableName, name }) => {
    expect(
      await admitCaseLawPopulationMaintenance({
        warn: mock(() => undefined),
        tableName,
        name,
        clock: () => 0,
        verdict: { kind: "normal", signals: [] },
        query: async () => {
          throw new TypeError("exempt work must not read backlog");
        },
      }),
    ).toEqual({ kind: "normal", signals: [] });
  },
);

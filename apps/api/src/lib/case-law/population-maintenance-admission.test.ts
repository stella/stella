import { beforeEach, expect, mock, test } from "bun:test";

import { resetIndicatorWarningsForTesting } from "@/api/db/indicator-query";

import { admitCaseLawPopulationMaintenance } from "./population-maintenance-admission";

beforeEach(resetIndicatorWarningsForTesting);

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
        expect(statement).toBe(
          "SELECT public.case_law_population_maintenance_backlog($1::integer) AS pending",
        );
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

test("a missing function holds after one bounded call and warns once", async () => {
  const warn = mock(() => undefined);
  const query = mock(async () => {
    throw Object.assign(new TypeError("undefined function"), { code: "42883" });
  });
  const verdict = await admitCaseLawPopulationMaintenance({
    warn,
    tableName: "case_law_decisions",
    clock: () => 0,
    verdict: { kind: "normal", signals: [] },
    query,
  });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(
    "SELECT public.case_law_population_maintenance_backlog($1::integer) AS pending",
    [8193],
  );
  expect(verdict.kind).toBe("unknown");
  expect(verdict.signals.at(0)).toMatchObject({
    indicator: "population_backlog",
    kind: "unknown",
    value: null,
  });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    "database_load_gate.indicators_unavailable",
    { failureCause: "population_backlog_unread", sqlState: "42883" },
  );
});

const failures = [
  "throw",
  "empty",
  "invalid",
  "fractional",
  "negative",
  "over-cap",
];
test.each(failures)(
  "an unavailable backlog (%s) holds maintenance",
  async (failure) => {
    const warn = mock(() => undefined);
    const verdict = await admitCaseLawPopulationMaintenance({
      warn,
      tableName: "case_law_decisions",
      clock: () => 0,
      verdict: { kind: "normal", signals: [] },
      query: async () => {
        switch (failure) {
          case "throw":
            throw Object.assign(new TypeError("read failed"), {
              code: "42501",
            });
          case "empty":
            return [];
          case "fractional":
            return [{ pending: 0.5 }];
          case "negative":
            return [{ pending: -1 }];
          case "over-cap":
            return [{ pending: 8194 }];
          default:
            return [{ pending: null }];
        }
      },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "database_load_gate.indicators_unavailable",
      {
        failureCause: "population_backlog_unread",
        ...(failure === "throw" ? { sqlState: "42501" } : {}),
      },
    );
    expect(verdict.kind).toBe("unknown");
    expect(verdict.signals.at(0)?.kind).toBe("unknown");
    expect(verdict.signals.at(0)?.value).toBeNull();
  },
);

test("a measured backlog needs no separate queue reads", async () => {
  const query = mock(async () => [{ pending: 3 }]);
  const verdict = await admitCaseLawPopulationMaintenance({
    warn: mock(() => undefined),
    tableName: "case_law_decisions",
    clock: () => 0,
    verdict: { kind: "normal", signals: [] },
    query,
  });
  expect(verdict.kind).toBe("normal");
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(
    "SELECT public.case_law_population_maintenance_backlog($1::integer) AS pending",
    [8193],
  );
});

test("a missing function preserves an injected stop verdict", async () => {
  const verdict = await admitCaseLawPopulationMaintenance({
    warn: mock(() => undefined),
    tableName: "case_law_decisions",
    clock: () => 0,
    verdict: { kind: "stop", signals: [] },
    query: async () => {
      throw Object.assign(new TypeError("undefined function"), {
        code: "42883",
      });
    },
  });
  expect(verdict.kind).toBe("stop");
  expect(verdict.signals.at(0)?.kind).toBe("unknown");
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

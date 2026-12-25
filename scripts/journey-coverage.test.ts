import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { BULLMQ_QUEUE_HOSTS } from "../apps/api/src/bullmq-queue-hosts";
import {
  coverageFailures,
  type CoverageState,
  coveredSurfaces,
  openSurfaces,
  queueNames,
  QUEUES,
  remainingGaps,
  resourceOfPattern,
  surfacesOf,
  writeRoutes,
} from "./journey-coverage";
import { excusesSomething, type JourneyException } from "./journey-exceptions";

const NOW = new Date("2027-01-10T00:00:00.000Z");
const CATALOG = `## time-entries

| Capability | Access | Scope | Feature | Reachable via | Route |
| --- | --- | --- | --- | --- | --- |
| \`time-entries.create\` | write | stella:billing_write | — | covered by \`save_time_entry\` | \`PUT /v1/time-entries/:workspaceId\` |
| \`time-entries.approval-queue.approve\` | write | stella:billing_write | — | covered by \`save_time_entry\` | \`POST /v1/time-entries/approve\` |
| \`time-entries.list\` | read | stella:read | — | covered by \`list_time_entries\` | \`GET /v1/time-entries/:workspaceId\` |
`;

const exception = (
  covers: string[],
  overrides: Partial<JourneyException> = {},
): JourneyException => ({
  id: "later",
  owner: "owner",
  reason: "The journey needs a stand-in",
  expiresAt: "2027-01-20T00:00:00.000Z",
  covers,
  ...overrides,
});

const state = (
  surfaces: string[],
  { gaps = {}, exceptions = [] }: Partial<Omit<CoverageState, "surfaces">> = {},
): CoverageState => ({ surfaces: new Set(surfaces), gaps, exceptions });

const check = (
  current: CoverageState,
  { covered = [], base }: { covered?: string[]; base?: CoverageState } = {},
) =>
  coverageFailures({
    current: { ...current, covered: new Set(covered) },
    base,
    now: NOW,
  });

test("a journey covers the resource its evidence writes, by the documented route", () => {
  const routes = writeRoutes(CATALOG);
  expect([...routes]).toEqual([
    ["PUT /v1/time-entries/:workspaceId", "time-entries"],
    ["POST /v1/time-entries/approve", "time-entries.approval-queue"],
  ]);
  expect(
    coveredSurfaces({
      journeys: [
        {
          evidence: ["approve-time", "navigation", "acknowledge"],
          screens: ["/time"],
          queues: ["push-notifications"],
        },
      ],
      kinds: {
        "approve-time": {
          pattern: /^POST \/v1\/time-entries\/approve$/u,
          domain: "time-entries",
        },
        acknowledge: { pattern: /^PUT \/v1\/me\/notice$/u, domain: null },
      },
      routes,
    }),
  ).toEqual(
    new Set([
      "write:time-entries.approval-queue",
      "screen:/time",
      "queue:push-notifications",
    ]),
  );
});

test("a lookup is no write to cover, another GET is", () => {
  const row = (id: string, method: string) =>
    `| \`${id}\` | write | stella:matters_write | — | generic invoke | \`${method} /v1/reports/:id\` |`;
  const surfaces = (...rows: string[]) => [
    ...surfacesOf({ catalog: rows.join("\n"), screens: [], queues: [] }),
  ];
  const other = row("labels.create", "POST");
  expect([
    ...writeRoutes(`${row("reports.exports.get", "GET")}\n${other}`),
  ]).toEqual([["POST /v1/reports/:id", "labels"]]);
  expect(surfaces(row("reports.exports.get", "GET"), other)).toEqual([
    "write:labels",
  ]);
  for (const write of [
    row("reports.exports.get", "POST"),
    row("reports.exports.generate", "GET"),
  ]) {
    expect(surfaces(write, other)).toEqual([
      "write:reports.exports",
      "write:labels",
    ]);
  }
  expect(
    surfaces(
      row("reports.exports.get", "GET"),
      row("reports.exports.delete", "DELETE"),
    ),
  ).toEqual(["write:reports.exports"]);
  const unrouted =
    "| `reports.exports.get` | write | stella:matters_write | — | — | — |";
  expect(surfaces(unrouted)).toEqual(["write:reports.exports"]);
});

test("a parameter that also accepts a fixed segment means the route with the parameter", () => {
  const routes = new Map([
    ["PUT /v1/tasks/order", "tasks.order"],
    ["PUT /v1/tasks/:workspaceId", "tasks"],
  ]);
  expect(resourceOfPattern(/^PUT \/v1\/tasks\/(?<id>[^/]+)$/u, routes)).toBe(
    "tasks",
  );
  expect(
    resourceOfPattern(/^PUT \/v1\/tasks\/(?<id>[0-9a-f-]{36})$/u, routes),
    "a pattern that only accepts an id",
  ).toBe(resourceOfPattern(/^PUT \/v1\/tasks\/(?<id>[^/]+)$/u, routes));
  expect(resourceOfPattern(/^PUT \/v1\/tasks\/order$/u, routes)).toBe(
    "tasks.order",
  );
});

describe("a change to what stella can do", () => {
  const base = state(["screen:/time"], {});

  test("a new screen needs a journey or a dated exception", () => {
    const surfaces = ["screen:/time", "screen:/new"];
    const covered = ["screen:/time"];
    expect(check(state(surfaces), { covered, base })).toEqual([
      expect.stringContaining("Add a journey that covers screen:/new"),
    ]);
    expect(
      check(state(surfaces, { exceptions: [exception(["screen:/new"])] }), {
        covered,
        base,
      }),
    ).toEqual([]);
    expect(check(state(surfaces), { covered: surfaces, base })).toEqual([]);
  });

  test("an exception cannot replace a journey that existed", () => {
    expect(
      check(
        state(["screen:/time"], { exceptions: [exception(["screen:/time"])] }),
        { base },
      ),
    ).toEqual([expect.stringMatching(/^screen:\/time was covered: /u)]);
  });

  test("the list of gaps takes no new entry", () => {
    expect(
      check(
        state(["screen:/time", "screen:/new"], {
          gaps: { "screen:/new": "money" },
          exceptions: [exception(["area:money"])],
        }),
        { covered: ["screen:/time"], base },
      ),
    ).toEqual([expect.stringContaining("only shrinks")]);
  });

  test("a gap keeps its area, whose exception carries its date", () => {
    const surfaces = ["screen:/open"];
    const exceptions = [
      exception(["area:money"]),
      exception(["area:chat"], { id: "chat" }),
    ];
    expect(
      check(state(surfaces, { gaps: { "screen:/open": "chat" }, exceptions }), {
        base: state(surfaces, {
          gaps: { "screen:/open": "money" },
          exceptions,
        }),
      }),
    ).toEqual([expect.stringContaining("only shrinks")]);
  });

  test("a new or renewed exception lasts at most thirty days", () => {
    const old = exception(["screen:/new"], {
      expiresAt: "2027-06-01T00:00:00.000Z",
    });
    const surfaces = ["screen:/time", "screen:/new"];
    const current = state(surfaces, { exceptions: [old] });
    const covered = ["screen:/time"];
    expect(check(current, { covered, base })).toEqual([
      "The exception later may last at most 30 days",
    ]);
    expect(check(current, { covered, base: current })).toEqual([]);
  });
});

test("a covered or vanished gap leaves the list, and every area has a date", () => {
  const surfaces = ["screen:/time", "screen:/open"];
  const gaps = {
    "screen:/time": "money",
    "screen:/gone": "money",
    "screen:/open": "chat",
  };
  const covered = ["screen:/time"];
  const current = state(surfaces, {
    gaps,
    exceptions: [exception(["area:money"])],
  });
  expect(check(current, { covered })).toEqual([
    expect.stringContaining("--write"),
    "screen:/gone no longer exists: run bun scripts/journey-coverage.ts --write",
    "The gaps of area:chat need an exception with a date",
  ]);
  expect(
    remainingGaps(gaps, {
      surfaces: new Set(surfaces),
      covered: new Set(covered),
    }),
  ).toEqual({ "screen:/open": "chat" });
});

test("a name nobody knows is refused in a journey and in an exception", () => {
  expect(
    check(state(["screen:/a"], { exceptions: [exception(["queue:none"])] }), {
      covered: ["screen:/a", "screen:/typo"],
    }),
  ).toEqual([
    expect.stringMatching(/^screen:\/typo does not exist: /u),
    expect.stringMatching(/^queue:none does not exist: /u),
  ]);
});

test("the exception of an area may stay once its last gap is closed", () => {
  const surfaces = ["screen:/first", "screen:/last"];
  const base = state(surfaces, {
    gaps: { "screen:/last": "money" },
    exceptions: [exception(["area:money"])],
  });
  const closed = state(surfaces, { exceptions: base.exceptions });
  expect(check(closed, { covered: surfaces, base })).toEqual([]);
  expect(check(closed, { covered: surfaces, base: closed })).toEqual([]);
  expect(
    openSurfaces(exception(["area:money"]), {
      gaps: closed.gaps,
      covered: new Set(surfaces),
    }),
  ).toEqual([]);
  expect(
    check(state(surfaces, { exceptions: [exception(["area:mony"])] }), {
      covered: surfaces,
      base: state(surfaces),
    }),
  ).toEqual([expect.stringMatching(/^area:mony does not exist: /u)]);
});

test("a queue is read from an earlier revision as the module lists it", () => {
  expect(queueNames(readFileSync(QUEUES, "utf-8"))).toEqual(
    Object.keys(BULLMQ_QUEUE_HOSTS),
  );
});

test("an exception is needed until journeys cover all of it", () => {
  const open = (covered: string[]) =>
    openSurfaces(exception(["area:money", "screen:/new"]), {
      gaps: { "screen:/time": "money", "screen:/chat": "chat" },
      covered: new Set(covered),
    });
  expect(open([])).toEqual(["screen:/new", "screen:/time"]);
  expect(open(["screen:/new", "screen:/time"])).toEqual([]);
});

test("the exception of an area has a deadline while the area has a gap", () => {
  const gaps = { "screen:/chat": "chat" };
  expect(excusesSomething(exception(["area:chat"]), gaps)).toBe(true);
  expect(excusesSomething(exception(["area:money"]), gaps)).toBe(false);
  expect(excusesSomething(exception(["area:money", "screen:/new"]), gaps)).toBe(
    true,
  );
});

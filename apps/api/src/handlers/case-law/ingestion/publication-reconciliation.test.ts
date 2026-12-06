import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  publicationMonthWalk,
  publicationRange,
} from "@/api/lib/case-law/publication-ranges";
import type { PublicationCoverageRow } from "@/api/lib/case-law/publication-ranges";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { planPublicationUnit } from "./publication-reconciliation";

const now = new Date("2026-10-15T12:00:00Z");
const month = "0000pub:2026-08";
const day = `${month}-01`;
const tip = "0000pub:2026-09";
const sourceId = createSafeId<"caseLawSource">();
const walk = { ...publicationMonthWalk(now), firstSlice: month };

// Expected planner outputs for named ledger states, independent of the classifier.
const cases = [
  [
    "unswept",
    {
      type: "slice",
      reason: "sweep",
      slice: day,
      publicationWideListing: false,
    },
  ],
  [
    "failed",
    {
      type: "slice",
      reason: "retry",
      slice: day,
      publicationWideListing: false,
    },
  ],
  [
    "refused",
    {
      type: "slice",
      reason: "retry",
      slice: day,
      publicationWideListing: true,
    },
  ],
  ["freshRefused", { type: "idle" }],
  ["freshRefusalAfterOldFailure", { type: "idle" }],
  [
    "short",
    {
      type: "slice",
      reason: "short",
      slice: day,
      publicationWideListing: false,
    },
  ],
  [
    "terminalAccounted",
    {
      type: "slice",
      reason: "recheck",
      slice: day,
      publicationWideListing: false,
    },
  ],
  [
    "settled",
    {
      type: "slice",
      reason: "recheck",
      slice: day,
      publicationWideListing: false,
    },
  ],
  ["fresh", { type: "idle" }],
  ["held", { type: "idle" }],
  [
    "widerBudget",
    {
      type: "slice",
      reason: "retry",
      slice: day,
      publicationWideListing: true,
    },
  ],
  [
    "tipFirst",
    { type: "slice", reason: "tip", slice: tip, publicationWideListing: false },
  ],
] as const;

type RangeState = (typeof cases)[number][0];

type RangeFixture = {
  dayOfMonth: number;
  ageHours: number;
  declared: number;
  collected: number;
  terminal: number;
  base: "missing" | "counted" | "failed" | "wide-failed";
  cannotFitAge: number | null;
  recheck: { age: number; attemptedAge: number; timeouts: number } | null;
  held: boolean;
  tipFirst: boolean;
};

const HOUR_IN_MS = DAY_IN_MS / 24;
const dateAtAge = (age: number) => new Date(now.getTime() - age * HOUR_IN_MS);
const targetDay = (dayOfMonth: number) =>
  `${month}-${String(dayOfMonth).padStart(2, "0")}`;
const defaults = {
  dayOfMonth: 1,
  ageHours: 40 * 24,
  declared: 10,
  collected: 10,
  terminal: 0,
  base: "counted",
  cannotFitAge: null,
  recheck: null,
  held: false,
  tipFirst: false,
} satisfies RangeFixture;
const overrides: Record<RangeState, Partial<RangeFixture>> = {
  unswept: { base: "missing" },
  failed: { base: "failed" },
  refused: { base: "failed", cannotFitAge: 24 * 50 },
  freshRefused: { base: "wide-failed", ageHours: 2, cannotFitAge: 48 },
  freshRefusalAfterOldFailure: {
    base: "failed",
    ageHours: 48,
    cannotFitAge: 2,
  },
  short: { collected: 8 },
  terminalAccounted: { collected: 9, terminal: 1 },
  settled: {},
  fresh: { collected: 8, ageHours: 0 },
  held: { base: "failed", held: true },
  widerBudget: {
    base: "failed",
    recheck: { age: 48, attemptedAge: 40, timeouts: 2 },
  },
  tipFirst: {
    base: "failed",
    tipFirst: true,
    recheck: { age: 48, attemptedAge: 40, timeouts: 2 },
  },
};

const plan = async (fixture: RangeFixture) => {
  const slice = targetDay(fixture.dayOfMonth);
  const half = `${month}-${fixture.dayOfMonth <= 15 ? "first" : "last"}`;
  const otherHalf = `${month}-${fixture.dayOfMonth <= 15 ? "last" : "first"}`;
  const proof = {
    reported: fixture.declared,
    collected: fixture.declared,
    checkedAt: now,
  };
  const rows: PublicationCoverageRow[] = [
    { slice: `${month}:split`, ...proof },
    { slice: `${half}:split`, ...proof },
    ...[
      tip,
      otherHalf,
      ...publicationRange(half).children.filter((child) => child !== slice),
    ]
      .filter((child) => !fixture.tipFirst || child !== tip)
      .map((child) => ({ slice: child, ...proof })),
  ];
  const failureTag = {
    counted: null,
    failed: "deadline",
    "wide-failed": "wide-listing-failed",
  } as const;
  if (fixture.base !== "missing") {
    const counted = fixture.base === "counted";
    rows.push({
      slice,
      reported: counted ? fixture.declared : null,
      collected: counted ? fixture.collected : null,
      checkedAt: dateAtAge(fixture.ageHours),
      walkError: counted ? null : failureTag[fixture.base],
    });
  }
  if (fixture.cannotFitAge !== null) {
    rows.push({
      slice: `${slice}:cannot-fit`,
      reported: null,
      collected: null,
      checkedAt: dateAtAge(fixture.cannotFitAge),
      walkError: "cannot-fit",
    });
  }
  if (fixture.recheck !== null) {
    rows.push({
      slice: `${slice}:recheck`,
      reported: fixture.recheck.timeouts,
      collected: fixture.recheck.timeouts,
      checkedAt: dateAtAge(fixture.recheck.age),
      proofObservedAt: dateAtAge(
        Math.min(fixture.recheck.age, fixture.recheck.attemptedAge),
      ),
    });
  }
  const terminalCounts =
    fixture.terminal === 0 ? [] : [[slice, fixture.terminal]];
  const transport = drizzle(async (query) => ({
    rows: query.includes('from "case_law_reconciliation_items"')
      ? terminalCounts
      : rows.map((row) => [
          row.slice,
          row.reported,
          row.collected,
          row.checkedAt,
          row.walkError ?? null,
          row.proofObservedAt ?? null,
        ]),
  }));
  const scopedDb: ScopedDb = async (read) =>
    await read(asTestRaw<Transaction>(transport));
  return await planPublicationUnit({
    scopedDb,
    sourceId,
    walk,
    now,
    heldSlices: new Set(fixture.held ? [slice] : []),
    hasDueParkedItems: false,
  });
};

test.each(cases)(
  "publication planner assigns %s to its expected placement",
  async (state, expected) => {
    expect(await plan({ ...defaults, ...overrides[state] })).toEqual(expected);
  },
);

// Model the public scheduling categories and their age windows, independent of
// the SQL row shape, its classification, and the queue assembly.
const expectedPlacement = (fixture: RangeFixture) => {
  const work = (
    reason: "tip" | "retry" | "sweep" | "short" | "recheck",
    publicationWideListing = false,
    slice = targetDay(fixture.dayOfMonth),
  ) => ({ type: "slice" as const, reason, slice, publicationWideListing });
  const idle = { type: "idle" } as const;
  const counted = fixture.base === "counted";
  const failure = fixture.base === "failed" || fixture.base === "wide-failed";
  const proofAge = counted ? fixture.ageHours : Infinity;
  const openRefusal =
    (fixture.cannotFitAge ?? Infinity) <= proofAge &&
    fixture.cannotFitAge !== null;
  const openRecheck =
    fixture.recheck !== null && fixture.recheck.age <= proofAge
      ? fixture.recheck
      : null;
  const attemptAge =
    openRecheck === null
      ? fixture.ageHours
      : Math.min(openRecheck.age, openRecheck.attemptedAge);
  const wasWideDay = fixture.cannotFitAge !== null;
  const short = fixture.declared > fixture.collected + fixture.terminal;
  const placements = [
    [fixture.tipFirst, work("tip", false, tip)],
    [fixture.held, idle],
    [
      openRefusal && failure,
      Math.min(fixture.ageHours, attemptAge, fixture.cannotFitAge ?? Infinity) >
      24
        ? work("retry", true)
        : idle,
    ],
    [
      (openRecheck?.timeouts ?? 0) >= 2,
      fixture.base === "wide-failed" && attemptAge < 24
        ? idle
        : work("retry", true),
    ],
    [openRefusal || fixture.base === "missing", work("sweep", wasWideDay)],
    [failure, attemptAge > 24 ? work("retry", wasWideDay) : idle],
    [short, attemptAge > 24 ? work("short", wasWideDay) : idle],
  ] as const;
  return (
    placements.find(([matches]) => matches)?.[1] ??
    (attemptAge > 30 * 24 ? work("recheck", wasWideDay) : idle)
  );
};

const ageHours = fc.oneof(
  fc.constantFrom(0, 23, 24, 25, 719, 720, 721),
  fc.nat(1080),
);

test("publication planner follows the independent placement table across generated ledgers", async () => {
  await assertProperty(
    "publication planner follows the independent placement table across generated ledgers",
    fc.asyncProperty(
      fc.record({
        dayOfMonth: fc.integer({ min: 1, max: 31 }),
        ageHours,
        declared: fc.nat(40),
        collected: fc.nat(40),
        terminal: fc.nat(40),
        base: fc.constantFrom("missing", "counted", "failed", "wide-failed"),
        cannotFitAge: fc.option(ageHours, { nil: null }),
        recheck: fc.option(
          fc.record({
            age: ageHours,
            attemptedAge: ageHours,
            timeouts: fc.integer({ min: 0, max: 2 }),
          }),
          { nil: null },
        ),
        held: fc.boolean(),
        tipFirst: fc.boolean(),
      }),
      async (fixture) => {
        expect(await plan(fixture)).toEqual(expectedPlacement(fixture));
      },
    ),
  );
});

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
      reason: "sweep",
      slice: day,
      publicationWideListing: true,
    },
  ],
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

const plan = async (state: RangeState, ageDays: number) => {
  const checkedAt = new Date(now.getTime() - ageDays * DAY_IN_MS);
  const proof = { reported: 10, collected: 10, checkedAt };
  const rows: PublicationCoverageRow[] = [
    { slice: `${month}:split`, ...proof },
    { slice: `${month}-first:split`, ...proof },
    ...[
      tip,
      `${month}-last`,
      ...publicationRange(`${month}-first`).children.slice(1),
    ]
      .filter((slice) => state !== "tipFirst" || slice !== tip)
      .map((slice) => ({ slice, ...proof, checkedAt: now })),
  ];
  const counted = { slice: day, ...proof };
  const failed = {
    slice: day,
    reported: null,
    collected: null,
    walkError: "deadline",
    checkedAt,
  };
  const fixtures: Record<RangeState, PublicationCoverageRow[]> = {
    unswept: [],
    failed: [failed],
    refused: [
      failed,
      { ...failed, slice: `${day}:cannot-fit`, walkError: "cannot-fit" },
    ],
    short: [{ ...counted, collected: 8 }],
    terminalAccounted: [{ ...counted, collected: 9 }],
    settled: [counted],
    fresh: [{ ...counted, collected: 8, checkedAt: now }],
    held: [failed],
    widerBudget: [failed, { ...counted, slice: `${day}:recheck`, reported: 2 }],
    tipFirst: [failed, { ...counted, slice: `${day}:recheck`, reported: 2 }],
  };
  rows.push(...fixtures[state]);
  const terminalCounts = state === "terminalAccounted" ? [[day, 1]] : [];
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
    heldSlices: new Set(state === "held" ? [day] : []),
    hasDueParkedItems: false,
  });
};

test.each(cases)(
  "publication planner assigns %s to its expected placement",
  async (state, expected) => {
    expect(await plan(state, 40)).toEqual(expected);
  },
);

test("publication planner follows the independent placement table as old ranges age", async () => {
  await assertProperty(
    "publication planner follows the independent placement table as old ranges age",
    fc.asyncProperty(
      fc.constantFrom(...cases),
      fc.integer({ min: 31, max: 180 }),
      async ([state, expected], age) => {
        expect(await plan(state, age)).toEqual(expected);
      },
    ),
  );
});

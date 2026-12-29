import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  indexRateEntries,
  selectEffectiveRateAcrossTables,
} from "./rate-selection";

// Most specific owner first, as the resolver orders a matter's candidates.
const OWNER_TABLES = ["matter", "client", "firm"] as const;
const USERS = ["user-1", "user-2"] as const;
const ROLES = ["partner", "associate", "paralegal"] as const;
const ACTIVITIES = ["research", "hearing"] as const;
const DATES = ["2025-01-01", "2025-06-01", "2026-01-01", "2026-12-31"] as const;

type TestRateEntry = {
  id: string;
  rateTableId: string;
  userId: string | null;
  role: string | null;
  activityCode: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  hourlyRate: number;
};

const entryArb = (tables: readonly string[]): fc.Arbitrary<TestRateEntry> =>
  fc
    .record({
      id: fc.uuid(),
      rateTableId: fc.constantFrom(...tables),
      selector: fc.constantFrom("user", "role", "default"),
      userId: fc.constantFrom(...USERS),
      role: fc.constantFrom(...ROLES),
      activityCode: fc.option(fc.constantFrom(...ACTIVITIES), { nil: null }),
      from: fc.integer({ min: 0, max: DATES.length - 1 }),
      span: fc.option(fc.integer({ min: 0, max: DATES.length - 1 }), {
        nil: null,
      }),
      hourlyRate: fc.integer({ min: 100, max: 50_000 }),
    })
    .map((raw) => {
      const effectiveFrom = DATES.at(raw.from) ?? DATES[0];
      const effectiveTo =
        raw.span === null
          ? null
          : (DATES.at(Math.min(DATES.length - 1, raw.from + raw.span)) ?? null);
      return {
        id: raw.id,
        rateTableId: raw.rateTableId,
        userId: raw.selector === "user" ? raw.userId : null,
        role: raw.selector === "role" ? raw.role : null,
        activityCode: raw.activityCode,
        effectiveFrom,
        effectiveTo,
        hourlyRate: raw.hourlyRate,
      };
    });

type Lookup = {
  userId: string;
  roles: readonly string[];
  activityCode: string | null;
  dateWorked: string;
};

const lookupArb: fc.Arbitrary<Lookup> = fc.record({
  userId: fc.constantFrom(...USERS),
  roles: fc.subarray([...ROLES]),
  activityCode: fc.option(fc.constantFrom(...ACTIVITIES), { nil: null }),
  dateWorked: fc.constantFrom(...DATES),
});

const applies = (entry: TestRateEntry, lookup: Lookup) =>
  entry.effectiveFrom <= lookup.dateWorked &&
  (entry.effectiveTo === null || entry.effectiveTo >= lookup.dateWorked) &&
  (entry.activityCode === null || entry.activityCode === lookup.activityCode) &&
  (entry.userId === null || entry.userId === lookup.userId) &&
  (entry.role === null || lookup.roles.includes(entry.role));

// Within one table: activity-qualified before unqualified; person, then
// roles in canonical order, then the table default.
const withinTableRank = (entry: TestRateEntry, lookup: Lookup) => {
  const activity = entry.activityCode === null ? 100 : 0;
  if (entry.userId !== null) {
    return activity;
  }
  if (entry.role !== null) {
    return activity + 10 + lookup.roles.indexOf(entry.role);
  }
  return activity + 90;
};

/**
 * Brute force over every candidate line: the most specific owner's table
 * that has any applicable line wins, then the within-table rank, then the
 * newest line (input order is newest first).
 */
const oracle = (
  entries: readonly TestRateEntry[],
  rateTableIds: readonly string[],
  lookup: Lookup,
) => {
  let best: { rank: number; entry: TestRateEntry } | undefined;
  for (const entry of entries) {
    const tableRank = rateTableIds.indexOf(entry.rateTableId);
    if (tableRank === -1 || !applies(entry, lookup)) {
      continue;
    }
    const rank = tableRank * 1000 + withinTableRank(entry, lookup);
    if (best === undefined || rank < best.rank) {
      best = { rank, entry };
    }
  }
  return best?.entry;
};

describe("rate table precedence across owners", () => {
  test("the resolved line equals a brute-force oracle over all candidate lines", async () => {
    await assertProperty(
      "the resolved line equals a brute-force oracle over all candidate lines",
      fc.property(
        fc.array(entryArb(OWNER_TABLES), { maxLength: 40 }),
        fc.subarray([...OWNER_TABLES]),
        lookupArb,
        (entries, rateTableIds, lookup) => {
          const selected = selectEffectiveRateAcrossTables({
            entries: indexRateEntries(entries),
            rateTableIds,
            ...lookup,
          });
          expect(selected?.id).toBe(oracle(entries, rateTableIds, lookup)?.id);
        },
      ),
    );
  });

  test("adding a less specific table never changes a lookup a more specific table prices", async () => {
    await assertProperty(
      "adding a less specific table never changes a lookup a more specific table prices",
      fc.property(
        fc.array(entryArb(["matter", "client"]), { maxLength: 30 }),
        fc.array(entryArb(["firm"]), { maxLength: 15 }),
        lookupArb,
        (specificEntries, firmEntries, lookup) => {
          const before = selectEffectiveRateAcrossTables({
            entries: indexRateEntries(specificEntries),
            rateTableIds: ["matter", "client"],
            ...lookup,
          });
          const after = selectEffectiveRateAcrossTables({
            entries: indexRateEntries([...specificEntries, ...firmEntries]),
            rateTableIds: ["matter", "client", "firm"],
            ...lookup,
          });
          if (before !== undefined) {
            expect(after?.id).toBe(before.id);
          } else if (after !== undefined) {
            expect(after.rateTableId).toBe("firm");
          }
        },
      ),
    );
  });
});

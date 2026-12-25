import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import { vatRates } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  checkVatRateOverlap,
  overlappingVatRatePeriods,
  resolveVatRate,
} from "@/api/lib/billing/vat-rates";
import { createSafeId } from "@/api/lib/branded-types";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

setDefaultTimeout(120_000); // timeout: the shared PGlite RLS fixture builds its schema once for the file

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const FIRST_HALF_ID = createSafeId<"vatRate">();

beforeAll(async () => {
  fixture = await getRlsFixture();
});
afterAll(releaseRlsFixture);

/**
 * 21 % in the first half of 2025, nothing in the second, 22 % from 2026 on,
 * and a withdrawn period in 2023. The rows are rolled back after `work`.
 */
const withStoredRates = async (work: (tx: Transaction) => Promise<void>) => {
  const { ids } = fixture;
  await fixture.dryScopedQuery(
    [],
    ids.orgA,
    async (tx) => {
      const rate = {
        organizationId: ids.orgA,
        code: "cz-standard",
        name: "Základní sazba",
      };
      await tx.insert(vatRates).values([
        {
          ...rate,
          id: FIRST_HALF_ID,
          rateBps: 2100,
          validFrom: "2025-01-01",
          validTo: "2025-07-01",
        },
        { ...rate, rateBps: 2200, validFrom: "2026-01-01", validTo: null },
        {
          ...rate,
          rateBps: 1900,
          validFrom: "2023-01-01",
          validTo: "2024-01-01",
          archivedAt: new Date("2024-02-01T00:00:00Z"),
        },
        {
          ...rate,
          code: "cz-reduced",
          rateBps: 1200,
          validFrom: "2020-01-01",
          validTo: null,
        },
      ]);
      await work(testTransaction(tx));
    },
    ids.userA1,
  );
};

test("a rate applies from its first day up to, but not on, the day it ends", async () => {
  await withStoredRates(async (tx) => {
    const applied = [];
    for (const on of [
      "2023-06-01",
      "2024-12-31",
      "2025-01-01",
      "2025-06-30",
      "2025-07-01",
      "2025-12-31",
      "2026-01-01",
      "2099-12-31",
    ]) {
      const rate = await resolveVatRate(tx, {
        organizationId: fixture.ids.orgA,
        code: "cz-standard",
        on,
      });
      applied.push([on, rate.isOk() ? rate.value.rateBps : rate.error.status]);
    }
    expect(applied).toEqual([
      ["2023-06-01", 404],
      ["2024-12-31", 404],
      ["2025-01-01", 2100],
      ["2025-06-30", 2100],
      ["2025-07-01", 404],
      ["2025-12-31", 404],
      ["2026-01-01", 2200],
      ["2099-12-31", 2200],
    ]);
  });
});

describe("two rates under one code never apply on the same day", () => {
  const PERIODS = [
    // Free: the withdrawn period, and the gaps up to a neighbour's own day.
    ["2023-03-01", "2023-04-01", "free"],
    ["2024-01-01", "2025-01-01", "free"],
    ["2025-07-01", "2026-01-01", "free"],
    // One shared day is enough.
    ["2024-01-01", "2025-01-02", "taken"],
    ["2025-06-30", "2025-08-01", "taken"],
    ["2025-12-31", "2026-01-02", "taken"],
    ["2025-03-01", "2025-04-01", "taken"],
    ["2024-01-01", "2025-12-31", "taken"],
    // An open end reaches every later period.
    ["2024-06-01", null, "taken"],
    ["2025-09-01", null, "taken"],
    ["2030-01-01", "2031-01-01", "taken"],
  ] as const;

  test("one rate added by hand", async () => {
    await withStoredRates(async (tx) => {
      const outcomes = [];
      for (const [startDate, endDate] of PERIODS) {
        const checked = await checkVatRateOverlap(tx, {
          organizationId: fixture.ids.orgA,
          code: "cz-standard",
          startDate,
          endDate,
        });
        outcomes.push([
          startDate,
          endDate,
          checked.isOk() ? "free" : checked.error.status,
        ]);
      }
      expect(outcomes).toEqual(
        PERIODS.map(([start, end, outcome]) => [
          start,
          end,
          outcome === "free" ? "free" : 409,
        ]),
      );
    });
  });

  test("the statutory rates added together", async () => {
    await withStoredRates(async (tx) => {
      const taken = await overlappingVatRatePeriods(tx, {
        organizationId: fixture.ids.orgA,
        periods: PERIODS.map(([validFrom, validTo]) => ({
          code: "cz-standard",
          validFrom,
          validTo,
        })),
      });
      expect([...taken].toSorted((left, right) => left - right)).toEqual([
        3, 4, 5, 6, 7, 8, 9, 10,
      ]);
    });
  });

  test("a rate being edited does not collide with itself, only with the others", async () => {
    await withStoredRates(async (tx) => {
      const edit = async (endDate: string | null) =>
        await checkVatRateOverlap(tx, {
          organizationId: fixture.ids.orgA,
          code: "cz-standard",
          startDate: "2025-01-01",
          endDate,
          excludeId: FIRST_HALF_ID,
        });
      expect((await edit("2026-01-01")).isOk()).toBe(true);
      expect((await edit(null)).isErr()).toBe(true);
    });
  });

  test("a period has to last at least a day", async () => {
    await withStoredRates(async (tx) => {
      for (const endDate of ["2025-08-01", "2025-07-31"]) {
        const checked = await checkVatRateOverlap(tx, {
          organizationId: fixture.ids.orgA,
          code: "cz-standard",
          startDate: "2025-08-01",
          endDate,
        });
        expect(checked.isErr() && checked.error.status).toBe(400);
      }
    });
  });
});

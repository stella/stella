import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  type ItemBuildFailure,
  WALK_WINDOW_REWALK,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { assertProperty } from "@stll/property-testing";

import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "@/api/lib/errors/read-outcome";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

import {
  advancedItemFailureRows,
  type ItemBuildFailureHold,
  loadItemBuildFailureHold,
  planItemBuildFailureHold,
  rewalkSlicesOf,
  unsettledItemBuildFailures,
} from "./item-build-failure-hold";

const failureArbitrary: fc.Arbitrary<ItemBuildFailure> = fc.oneof(
  fc.record({
    kind: fc.constant("refused_typed" as const),
    reference: fc.option(fc.string(), { nil: null }),
  }),
  fc.record({
    kind: fc.constant("read_failed" as const),
    reference: fc.option(fc.string(), { nil: null }),
    httpStatus: fc.option(fc.integer({ min: 100, max: 599 }), { nil: null }),
    rewalk: fc.oneof(
      fc.constant(WALK_WINDOW_REWALK),
      fc.record({ fromSlice: fc.string(), toSlice: fc.string() }),
    ),
  }),
  fc.record({
    kind: fc.constantFrom(
      "listing_invalid" as const,
      "unkeyable" as const,
      "build_failed" as const,
    ),
    reference: fc.option(fc.string(), { nil: null }),
  }),
);

const UNKEYABLE: ItemBuildFailure = { kind: "unkeyable", reference: "row-1" };

const SOURCE = caseLawSourceRow({ name: "Held page source" });

describe("the hold on a page with unbuilt items is bounded", () => {
  test("the same page advances within the bound, whatever hold it starts from", async () => {
    await assertProperty(
      "the same page advances within the bound, whatever hold it starts from",
      fc.property(
        fc.option(
          fc.record({
            sourceCursor: fc.option(fc.constantFrom("a", "b"), { nil: null }),
            cycles: fc.integer({ min: 1, max: 50 }),
          }),
          { nil: null },
        ),
        fc.option(fc.constantFrom("a", "b"), { nil: null }),
        fc.array(failureArbitrary, { minLength: 1, maxLength: 5 }),
        (start, cursor, failures) => {
          let prior: ItemBuildFailureHold | null = start;
          for (
            let cycle = 1;
            cycle <= UNAVAILABLE_CYCLES_BEFORE_MARKING;
            cycle++
          ) {
            const plan = planItemBuildFailureHold({
              unsettled: failures,
              prior,
              cursor,
            });
            if (plan.type === "advance") {
              expect(plan.failures).toEqual(failures);
              expect(plan.cycles).toBeGreaterThanOrEqual(cycle);
              return;
            }
            expect(plan.type).toBe("hold");
            if (plan.type === "hold") {
              expect(plan.hold.sourceCursor).toBe(cursor);
              prior = plan.hold;
            }
          }
          throw new Error("held past the bound");
        },
      ),
    );
  });

  test("a fresh page holds for each cycle below the bound, then advances", () => {
    const plans = [];
    let prior: ItemBuildFailureHold | null = null;
    for (let cycle = 1; cycle <= UNAVAILABLE_CYCLES_BEFORE_MARKING; cycle++) {
      const plan = planItemBuildFailureHold({
        unsettled: [UNKEYABLE],
        prior,
        cursor: "c",
      });
      plans.push(plan);
      prior = plan.type === "hold" ? plan.hold : null;
    }
    expect(plans).toEqual([
      { type: "hold", hold: { sourceCursor: "c", cycles: 1 } },
      { type: "hold", hold: { sourceCursor: "c", cycles: 2 } },
      { type: "advance", cycles: 3, failures: [UNKEYABLE] },
    ]);
  });

  test("a page held again after it passed its items passes them at once", () => {
    // Another hold kept the page after it recorded its items; the stored
    // hold stays at the bound, so they are not counted from one again.
    expect(
      planItemBuildFailureHold({
        unsettled: [UNKEYABLE],
        prior: {
          sourceCursor: "c",
          cycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
        },
        cursor: "c",
      }),
    ).toEqual({
      type: "advance",
      cycles: UNAVAILABLE_CYCLES_BEFORE_MARKING,
      failures: [UNKEYABLE],
    });
  });

  test("the count never passes the bound, however long one cursor holds", async () => {
    await assertProperty(
      "the count never passes the bound, however long one cursor holds",
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.array(failureArbitrary, { minLength: 1, maxLength: 3 }),
        (rounds, failures) => {
          let prior: ItemBuildFailureHold | null = null;
          for (let round = 0; round < rounds; round++) {
            const plan = planItemBuildFailureHold({
              unsettled: failures,
              prior,
              cursor: "c",
            });
            switch (plan.type) {
              case "hold":
                prior = plan.hold;
                break;
              // The pipeline stores the advanced page at the cycles it passed.
              case "advance":
                prior = { sourceCursor: "c", cycles: plan.cycles };
                break;
              case "settled":
                throw new Error("a page with failures settled");
              default:
                plan satisfies never;
                throw new Error("unhandled plan");
            }
            expect(prior.cycles).toBeLessThanOrEqual(
              UNAVAILABLE_CYCLES_BEFORE_MARKING,
            );
          }
        },
      ),
    );
  });

  test("a page with nothing unsettled is settled, whatever was held", () => {
    expect(
      planItemBuildFailureHold({
        unsettled: [],
        prior: { sourceCursor: "c", cycles: 2 },
        cursor: "c",
      }),
    ).toEqual({ type: "settled" });
  });
});

describe("which failures a page leaves unsettled", () => {
  test("a typed refusal is settled by the row it returns, nothing else is", async () => {
    await assertProperty(
      "a typed refusal is settled by the row it returns, nothing else is",
      fc.property(
        fc.array(failureArbitrary, { maxLength: 8 }),
        fc.nat({ max: 8 }),
        (failures, typedRows) => {
          const claimed = failures.filter(
            ({ kind }) => kind === "refused_typed",
          ).length;
          const unsettled = unsettledItemBuildFailures({
            decisions: Array.from({ length: typedRows }, () => ({
              plainTextOutcome: { type: "item_build_failed" },
            })),
            itemBuildFailures: failures,
          });
          expect(unsettled.length).toBe(
            failures.length - Math.min(claimed, typedRows),
          );
        },
      ),
    );
  });
});

describe("a ledger row per advanced item", () => {
  const rows = (failures: readonly ItemBuildFailure[]) =>
    advancedItemFailureRows({
      sourceId: SOURCE.id,
      adapterKey: "cz-regional",
      cursor: "2026-12-17:0",
      cycles: 3,
      failures,
      observation: { order: 1n, observedAt: new Date(0) },
    });

  test("names the kind, the cycles held and a replayable identity", () => {
    const [row] = rows([UNKEYABLE]);
    expect(row).toMatchObject({
      caseNumber: "row-1",
      errorType: "item_build_failed:unkeyable",
      errorMessage:
        "unkeyable; its page held the cursor 3 consecutive cycles, then passed it",
      cursor: "2026-12-17:0",
      evidenceRetryClass: "permanent",
    });
    expect(row?.replayEvidence).toBeDefined();
  });

  test("the same item advanced again keeps its identity", () => {
    expect(rows([UNKEYABLE]).at(0)?.recordIdentity).toBe(
      rows([UNKEYABLE]).at(0)?.recordIdentity,
    );
    expect(
      rows([{ kind: "build_failed", reference: "row-1" }]).at(0)
        ?.recordIdentity,
    ).not.toBe(rows([UNKEYABLE]).at(0)?.recordIdentity);
  });
});

describe("the slices a passed page marks owed", () => {
  /** Months from 2025-01 to a present of 2026-03, as a monthly source walks them. */
  const months = {
    nextSlice: (slice: string) => {
      const [year = 0, month = 0] = slice.split("-").map(Number);
      const next =
        month === 12
          ? `${String(year + 1)}-01`
          : `${String(year)}-${String(month + 1).padStart(2, "0")}`;
      return next > "2026-03" ? null : next;
    },
    previousSlice: (slice: string) => {
      const [year = 0, month = 0] = slice.split("-").map(Number);
      const previous =
        month === 1
          ? `${String(year - 1)}-12`
          : `${String(year)}-${String(month - 1).padStart(2, "0")}`;
      return previous < "2025-01" ? null : previous;
    },
    sliceOf: (now: Date) => now.toISOString().slice(0, 7),
    tipWindowDays: 3,
  };
  const NOW = new Date("2026-03-18T10:00:00Z");
  const unread = (fromSlice: string, toSlice: string): ItemBuildFailure => ({
    kind: "read_failed",
    reference: null,
    httpStatus: null,
    rewalk: { fromSlice, toSlice },
  });

  test("span each bound in walk order, once each", () => {
    expect(
      rewalkSlicesOf(
        [unread("2025-11", "2026-01"), unread("2025-12", "2025-12")],
        months,
        NOW,
      ),
    ).toEqual(["2025-11", "2025-12", "2026-01"]);
  });

  test("stop at the walk's present, which a year's bound can pass", () => {
    expect(rewalkSlicesOf([unread("2026-01", "2026-12")], months, NOW)).toEqual(
      ["2026-01", "2026-02", "2026-03"],
    );
  });

  test("are the next walk window for an unread read that names no slice", () => {
    const undated: ItemBuildFailure = {
      kind: "read_failed",
      reference: null,
      httpStatus: 503,
      rewalk: WALK_WINDOW_REWALK,
    };
    expect(rewalkSlicesOf([undated, UNKEYABLE], months, NOW)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
    ]);
    // Each once, beside an item's own slices.
    expect(
      rewalkSlicesOf(
        [unread("2025-11", "2026-02"), undated, undated],
        months,
        NOW,
      ),
    ).toEqual(["2025-11", "2025-12", "2026-01", "2026-02", "2026-03"]);
  });

  test("are none for a failure that is no unread read", () => {
    expect(rewalkSlicesOf([UNKEYABLE], months, NOW)).toEqual([]);
  });

  test("refuse bounds that never meet", () => {
    expect(() =>
      rewalkSlicesOf(
        [unread("2026-01", "2025-01")],
        { ...months, nextSlice: (slice) => `${slice}+` },
        NOW,
      ),
    ).toThrow("span more than");
  });
});

test("a malformed stored hold counts again from zero", () => {
  expect(
    loadItemBuildFailureHold({
      adapterKey: "cz-regional",
      config: { itemBuildFailureHold: { sourceCursor: "c", cycles: 0 } },
    }),
  ).toBeNull();
  expect(
    loadItemBuildFailureHold({
      adapterKey: "cz-regional",
      config: { itemBuildFailureHold: { sourceCursor: "c", cycles: 2 } },
    }),
  ).toEqual({ sourceCursor: "c", cycles: 2 });
});

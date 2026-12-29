import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  isExclusivePublisherGate,
  PUBLISHER_GATES,
} from "@stll/case-law-ingestion-core/publisher-gates";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  publisherHoursAt,
  publisherOpensAt,
} from "@/api/lib/rate-limit/publisher-request-hours";

const { hours } = PUBLISHER_GATES["ris-bka"].exclusiveAccess;

const at = (local: string) =>
  Temporal.PlainDateTime.from(local)
    .toZonedDateTime("Europe/Vienna")
    .toInstant();

// The oracle shares nothing with the implementation: wall-clock parts come
// from Intl and the holidays from a fixed list and the Easter formula.
const viennaParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});
const FIXED_HOLIDAYS = [
  "01-01",
  "01-06",
  "05-01",
  "08-15",
  "10-26",
  "11-01",
  "12-08",
  "12-25",
  "12-26",
];
const MOVABLE_AFTER_EASTER = [1, 39, 50, 60];
const DAY_MS = 86_400_000;

const easterSunday = (year: number): number => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
};

const oracleOpen = (epochMs: number): boolean => {
  const parts = Object.fromEntries(
    viennaParts
      .formatToParts(new Date(epochMs))
      .map(({ type, value }) => [type, value]),
  );
  const hour = Number(parts["hour"]);
  if (hour >= 20 || hour < 5) {
    return true;
  }
  const year = Number(parts["year"]);
  const day = Date.UTC(year, Number(parts["month"]) - 1, Number(parts["day"]));
  const weekday = new Date(day).getUTCDay();
  return (
    weekday === 0 ||
    weekday === 6 ||
    FIXED_HOLIDAYS.includes([parts["month"], parts["day"]].join("-")) ||
    MOVABLE_AFTER_EASTER.some(
      (offset) => easterSunday(year) + offset * DAY_MS === day,
    )
  );
};

const START_MS = Date.UTC(2020, 0, 2);
const END_MS = Date.UTC(2030, 11, 20);
const instantMs = fc.oneof(
  fc.integer({ min: START_MS, max: END_MS }),
  // Whole hours and their neighbours, where the window opens and closes.
  fc
    .tuple(
      fc.integer({ min: START_MS / 3_600_000, max: END_MS / 3_600_000 }),
      fc.constantFrom(-1, 0, 1),
    )
    .map(([hour, offset]) => Math.trunc(hour) * 3_600_000 + offset),
);

describe("a gate's request hours", () => {
  test("the state matches an independent calculation and ends exactly at its boundary", async () => {
    await assertProperty(
      "the state matches an independent calculation and ends exactly at its boundary",
      fc.property(instantMs, (epochMs) => {
        const state = publisherHoursAt(
          hours,
          Temporal.Instant.fromEpochMilliseconds(epochMs),
        );
        const open = oracleOpen(epochMs);
        expect(state.status).toBe(open ? "open" : "closed");
        const boundary = (
          state.status === "open" ? state.closesAt : state.opensAt
        ).epochMilliseconds;
        expect(boundary).toBeGreaterThan(epochMs);
        expect(oracleOpen(boundary)).toBe(!open);
        for (let t = epochMs; t < boundary; t += 1_800_000) {
          expect(oracleOpen(t)).toBe(open);
        }
        expect(oracleOpen(boundary - 1)).toBe(open);
      }),
    );
  });

  test("a request that may leave also finishes inside the hours", async () => {
    await assertProperty(
      "a request that may leave also finishes inside the hours",
      fc.property(
        instantMs,
        fc.integer({ min: 1, max: 600_000 }),
        (epochMs, durationMs) => {
          const leaves = publisherOpensAt(
            hours,
            Temporal.Instant.fromEpochMilliseconds(epochMs),
            durationMs,
          ).epochMilliseconds;
          expect(leaves).toBeGreaterThanOrEqual(epochMs);
          expect(oracleOpen(leaves)).toBe(true);
          expect(oracleOpen(leaves + durationMs - 1)).toBe(true);
        },
      ),
    );
  });

  test.each([
    // Christmas Day, St Stephen's Day and a Sunday join into one window.
    ["2026-12-24T20:00", "open", "2026-12-28T05:00"],
    ["2026-12-24T19:59", "closed", "2026-12-24T20:00"],
    // Good Friday is a working day in Austria; Easter Monday is not.
    ["2026-04-03T12:00", "closed", "2026-04-03T20:00"],
    ["2026-04-06T12:00", "open", "2026-04-07T05:00"],
    // Both nights a clock change falls into still end at 05:00 local time.
    ["2026-03-28T23:00", "open", "2026-03-30T05:00"],
    ["2026-10-24T23:00", "open", "2026-10-27T05:00"],
  ] as const)("%s is %s until %s", (now, status, until) => {
    const state = publisherHoursAt(hours, at(now));
    expect(state.status).toBe(status);
    expect(
      (state.status === "open" ? state.closesAt : state.opensAt)
        .epochMilliseconds,
    ).toBe(at(until).epochMilliseconds);
  });

  test("past the holiday calendar only weekends and nights are open", () => {
    expect(publisherHoursAt(hours, at("2099-12-25T12:00")).status).toBe(
      "closed",
    );
  });

  test("one gate serves every RIS host", () => {
    const gates = Object.values(PUBLISHER_GATES).filter(({ hosts }) =>
      hosts.some((host) => host.endsWith("bka.gv.at")),
    );
    expect(gates).toEqual([PUBLISHER_GATES["ris-bka"]]);
    expect(isExclusivePublisherGate("ris-bka")).toBe(true);
    expect(PUBLISHER_GATES["ris-bka"].intervalMs).toBe(2000);
  });
});

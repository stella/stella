import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  timeEntryDateFloor,
  timeEntryDateRefusal,
  UNKNOWN_TIME_ENTRY_DATE_LIMITS,
} from "./time-entry-date";

const TODAY = Temporal.PlainDate.from("2024-03-01");
const daysBack = (days: number) => TODAY.subtract({ days }).toString();

describe("the first open day", () => {
  test("splits past days exactly where the refusal does", async () => {
    await assertProperty(
      "splits past days exactly where the refusal does",
      fc.property(
        // The stored setting is a Postgres integer without an upper bound.
        fc.option(
          fc.oneof(fc.nat({ max: 500 }), fc.nat({ max: 2_147_483_647 })),
        ),
        fc.option(fc.integer({ min: -40, max: 500 })),
        fc.integer({ min: -40, max: 600 }),
        (editWindowDays, lockedDaysBack, workedDaysBack) => {
          const today = TODAY.toString();
          const limits = {
            editWindowDays,
            lockedThrough:
              lockedDaysBack === null ? null : daysBack(lockedDaysBack),
          };
          const dateWorked = daysBack(workedDaysBack);
          const floor = timeEntryDateFloor({ today, limits });
          const open =
            dateWorked <= today &&
            (floor === null || dateWorked >= floor.earliestDate);
          expect(
            timeEntryDateRefusal({ dateWorked, today, limits }) === null,
          ).toBe(open);
        },
      ),
    );
  });

  test("an unread policy claims no limit on past days", () => {
    const input = {
      today: TODAY.toString(),
      limits: UNKNOWN_TIME_ENTRY_DATE_LIMITS,
    };
    expect(timeEntryDateFloor(input)).toBeNull();
    expect(
      timeEntryDateRefusal({ ...input, dateWorked: "1999-01-01" }),
    ).toBeNull();
    expect(
      timeEntryDateRefusal({ ...input, dateWorked: "2024-03-02" }),
    ).toEqual({ type: "future_date" });
  });
});

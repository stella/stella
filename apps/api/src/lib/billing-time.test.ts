import { describe, expect, test } from "bun:test";

import {
  timeEntryDateFloor,
  timeEntryDateLimits,
} from "@stll/api-contract/time-entry-date";
import { Temporal, todayFor } from "@stll/time";

import { formatTodayInTimeZone } from "@/api/lib/timezone";

import { DEFAULT_TIME_POLICY, getTimePolicyViolation } from "./billing-time";

describe("time policy", () => {
  test("the edit window includes its cutoff and approvers can use older dates", () => {
    const input = {
      policy: DEFAULT_TIME_POLICY,
      today: "2024-03-01",
      canApprove: false,
    };
    expect(
      getTimePolicyViolation({ ...input, dateWorked: "2023-12-02" }),
    ).toBeNull();
    expect(
      getTimePolicyViolation({ ...input, dateWorked: "2023-12-01" })?.code,
    ).toBe("outside_edit_window");
    expect(
      getTimePolicyViolation({ ...input, dateWorked: "2024-03-02" })?.code,
    ).toBe("future_date_worked");
    expect(
      getTimePolicyViolation({ ...input, dateWorked: "2024-02-30" })?.code,
    ).toBe("invalid_date_worked");
    expect(
      getTimePolicyViolation({
        ...input,
        dateWorked: "2023-12-01",
        canApprove: true,
      }),
    ).toBeNull();
  });

  test("the closed month boundary is inclusive for every role", () => {
    const policy = {
      ...DEFAULT_TIME_POLICY,
      timeLockedThroughMonth: "2024-02-29",
    };
    for (const canApprove of [false, true]) {
      expect(
        getTimePolicyViolation({
          policy,
          dateWorked: "2024-02-29",
          today: "2024-03-01",
          canApprove,
        })?.code,
      ).toBe("time_period_locked");
      expect(
        getTimePolicyViolation({
          policy,
          dateWorked: "2024-03-01",
          today: "2024-03-01",
          canApprove,
        }),
      ).toBeNull();
    }
  });

  test("requires a nonblank narrative only when configured", () => {
    const input = {
      policy: DEFAULT_TIME_POLICY,
      dateWorked: "2024-03-01",
      today: "2024-03-01",
      canApprove: false,
      narrative: "  ",
    };
    expect(getTimePolicyViolation(input)?.code).toBe("narrative_required");
    expect(
      getTimePolicyViolation({ ...input, narrative: undefined }),
    ).toBeNull();
    expect(
      getTimePolicyViolation({
        ...input,
        policy: { ...DEFAULT_TIME_POLICY, timeNarrativeRequired: false },
      }),
    ).toBeNull();
  });
});

// What a client offers (the days from the floor to its own today) against what
// the API accepts, on the days around each limit.
describe("the days a client offers", () => {
  const policies = [
    { timeEditWindowDays: 90, timeLockedThroughMonth: null },
    { timeEditWindowDays: 30, timeLockedThroughMonth: null },
    { timeEditWindowDays: 0, timeLockedThroughMonth: null },
    { timeEditWindowDays: 30, timeLockedThroughMonth: "2024-02-29" },
    { timeEditWindowDays: 1, timeLockedThroughMonth: "2024-01-31" },
  ];
  // One instant that is three different calendar days.
  const now = new Date("2024-03-10T10:30:00.000Z");
  const zones = ["Pacific/Kiritimati", "UTC", "Pacific/Pago_Pago"];

  for (const timezoneId of zones) {
    for (const canApprove of [false, true]) {
      test.each(policies)(
        `are the days the API accepts in ${timezoneId}, approver ${canApprove} (%j)`,
        (dateRule) => {
          const policy = { ...DEFAULT_TIME_POLICY, ...dateRule };
          const today = todayFor(
            timezoneId,
            Temporal.Instant.fromEpochMilliseconds(now.getTime()),
          );
          const serverToday = formatTodayInTimeZone({ timezoneId, now });
          expect(serverToday.isOk() && serverToday.value).toBe(
            today.toString(),
          );
          const floor = timeEntryDateFloor({
            today: today.toString(),
            limits: timeEntryDateLimits({ policy, canApprove }),
          });
          for (let back = -2; back <= 100; back++) {
            const dateWorked = today.subtract({ days: back }).toString();
            const offered =
              back >= 0 && (floor === null || dateWorked >= floor.earliestDate);
            const violation = getTimePolicyViolation({
              policy,
              dateWorked,
              today: today.toString(),
              canApprove,
            });
            expect({ dateWorked, allowed: violation === null }).toEqual({
              dateWorked,
              allowed: offered,
            });
          }
        },
      );
    }
  }
});

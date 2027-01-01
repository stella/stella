import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import {
  isLegislationWindowStatus,
  LEGISLATION_DOCUMENT_STATUSES,
} from "@stll/api-contract/legislation-status";

import {
  resolveStatuteDisplayStatus,
  STATUTE_STATUS_LABEL_KEYS,
} from "@/features/statutes/statute-status";

afterEach(() => {
  setSystemTime();
});

describe("statute display status", () => {
  test.each([
    { clock: "2026-12-31T04:00:00Z", reader: "a day behind" },
    { clock: "2027-01-01T12:00:00Z", reader: "on the day" },
    { clock: "2027-01-03T12:00:00Z", reader: "ahead" },
  ])(
    "the day comes with the status, not from a reader $reader",
    ({ clock }) => {
      setSystemTime(new Date(clock));
      const from = { end: { type: "open" }, validFrom: "2027-01-01" } as const;
      expect(
        (
          [
            ["historical", "2026-12-31"],
            ["current", "2027-01-01"],
            ["current", "2027-01-02"],
          ] as const
        ).map(([status, statusDay]) =>
          resolveStatuteDisplayStatus({ ...from, status, statusDay }),
        ),
      ).toEqual(["future", "current", "current"]);
    },
  );

  test("an unstated lifecycle remains visible as unclear when dates are absent", () => {
    const status = resolveStatuteDisplayStatus({
      end: { type: "open" },
      status: "unknown",
      statusDay: "2026-10-16",
      validFrom: null,
    });

    expect(status).toBe("unknown");
    expect(status === null ? null : STATUTE_STATUS_LABEL_KEYS[status]).toBe(
      "statutes.status.unknown",
    );
  });

  test("a consolidation that has not started is future, not superseded", () => {
    expect(
      resolveStatuteDisplayStatus({
        end: { type: "open" },
        status: "historical",
        statusDay: "2026-09-10",
        validFrom: "2027-01-01",
      }),
    ).toBe("future");
  });

  test.each(LEGISLATION_DOCUMENT_STATUSES.filter(isLegislationWindowStatus))(
    "a version marked %s with a stated limit is never announced as coming",
    (status) => {
      expect(
        resolveStatuteDisplayStatus({
          end: { type: "stated-until", on: "2027-01-02" },
          status,
          statusDay: "2026-09-10",
          validFrom: "2027-01-01",
        }),
      ).toBe("unknown");
    },
  );

  test.each(
    LEGISLATION_DOCUMENT_STATUSES.filter(
      (status) => !isLegislationWindowStatus(status),
    ),
  )("a recorded %s holds whatever the dates say", (status) => {
    for (const validFrom of [null, "2020-01-01", "2027-01-01"]) {
      expect(
        resolveStatuteDisplayStatus({
          end: { type: "open" },
          status,
          statusDay: "2026-09-10",
          validFrom,
        }),
      ).toBe(status);
    }
  });

  test("lifecycle statuses remain unchanged once their window has started", () => {
    expect(
      resolveStatuteDisplayStatus({
        end: { type: "open" },
        status: "current",
        statusDay: "2026-09-10",
        validFrom: "2026-01-01",
      }),
    ).toBe("current");
    expect(
      resolveStatuteDisplayStatus({
        end: { type: "open" },
        status: "historical",
        statusDay: "2026-09-10",
        validFrom: "2024-01-01",
      }),
    ).toBe("historical");
  });
});

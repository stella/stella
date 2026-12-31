import { describe, expect, test } from "bun:test";

import {
  isLegislationWindowStatus,
  LEGISLATION_DOCUMENT_STATUSES,
} from "@stll/api-contract/legislation-status";

import {
  resolveStatuteDisplayStatus,
  STATUTE_STATUS_LABEL_KEYS,
} from "@/features/statutes/statute-status";

describe("statute display status", () => {
  test("an unstated lifecycle remains visible as unclear when dates are absent", () => {
    const status = resolveStatuteDisplayStatus({
      end: { type: "open" },
      status: "unknown",
      today: "2026-10-16",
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
        today: "2026-09-10",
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
          today: "2026-09-10",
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
          today: "2026-09-10",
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
        today: "2026-09-10",
        validFrom: "2026-01-01",
      }),
    ).toBe("current");
    expect(
      resolveStatuteDisplayStatus({
        end: { type: "open" },
        status: "historical",
        today: "2026-09-10",
        validFrom: "2024-01-01",
      }),
    ).toBe("historical");
  });
});

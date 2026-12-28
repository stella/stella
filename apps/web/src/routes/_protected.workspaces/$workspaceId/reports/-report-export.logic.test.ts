import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/lib/safe-id";

import { reportStanding } from "./-report-export.logic";

const NOTHING_MADE = { download: null, resultEntityId: null } as const;

describe("how a report export stands", () => {
  test.each([{ status: "queued" }, { status: "running" }] as const)(
    "$status is being made",
    ({ status }) => {
      expect(reportStanding({ ...NOTHING_MADE, status })).toBe("preparing");
    },
  );

  test("a failed export is failed", () => {
    expect(reportStanding({ ...NOTHING_MADE, status: "failed" })).toBe(
      "failed",
    );
  });

  test("a report saved to the matter opens there", () => {
    expect(
      reportStanding({
        ...NOTHING_MADE,
        resultEntityId: toSafeId<"entity">("entity-1"),
        status: "completed",
      }),
    ).toBe("saved");
  });

  test("a finished export whose file was removed is gone", () => {
    expect(reportStanding({ ...NOTHING_MADE, status: "completed" })).toBe(
      "gone",
    );
  });
});

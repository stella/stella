import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import { deadlineUrgency, matterCardPreviewEnabled } from "./matter-card.logic";

describe("matter card preview admission", () => {
  test("does not enable the overview request for an archived card on hover", () => {
    expect(matterCardPreviewEnabled("archived", true)).toBe(false);
  });

  test("enables the overview request for an active card on hover", () => {
    expect(matterCardPreviewEnabled("active", true)).toBe(true);
  });
});

test.each([
  { deadline: "2026-10-31", urgency: "overdue" },
  { deadline: "2026-11-01", urgency: "soon" },
  { deadline: "2026-11-02", urgency: "soon" },
  { deadline: "2026-11-03", urgency: "thisWeek" },
  { deadline: "2026-11-07", urgency: "thisWeek" },
  { deadline: "2026-11-08", urgency: "later" },
] as const)(
  "on 1 November a deadline on $deadline is $urgency",
  ({ deadline, urgency }) => {
    expect(
      deadlineUrgency({
        deadline: Temporal.PlainDate.from(deadline),
        today: "2026-11-01",
      }),
    ).toBe(urgency);
  },
);

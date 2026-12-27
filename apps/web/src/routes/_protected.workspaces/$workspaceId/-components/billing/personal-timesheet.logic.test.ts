import { expect, test } from "bun:test";

import { toSafeId } from "@/lib/safe-id";

import { latestSuggestedDay, weekBefore } from "./personal-timesheet.logic";

const matter = (id: string, count: number) => ({
  matter: { id: toSafeId<"workspace">(id), name: id, reference: id },
  activeMinutes: 0,
  items: Array.from({ length: count }, (_, index) => ({
    fingerprint: `${id}-${index}`,
    startedAt: "2026-03-02T09:00:00.000Z",
    endedAt: "2026-03-02T09:30:00.000Z",
    durationMinutes: 30,
    engagedMinutes: 30,
    alreadyCovered: false,
    billableByDefault: true,
    signalCount: 1,
    evidence: [],
  })),
});

test("two weeks before today, one after the other and without today", () => {
  expect([weekBefore("2026-03-05", 1), weekBefore("2026-03-05", 8)]).toEqual([
    { startDate: "2026-02-26", endDate: "2026-03-04" },
    { startDate: "2026-02-19", endDate: "2026-02-25" },
  ]);
});

test("the latest day is this matter's, whatever others suggest later", () => {
  const days = [
    { date: "2026-03-01", matters: [matter("own", 1)] },
    { date: "2026-03-02", matters: [matter("other", 1), matter("own", 2)] },
    { date: "2026-03-03", matters: [matter("other", 1), matter("own", 0)] },
  ];
  expect(latestSuggestedDay({ days }, "own")).toBe("2026-03-02");
  expect(latestSuggestedDay({ days }, "third")).toBeNull();
});

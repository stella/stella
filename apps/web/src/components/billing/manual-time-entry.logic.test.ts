import { describe, expect, test } from "bun:test";

import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";
import { changedTimeEntryValues } from "@/components/billing/manual-time-entry.logic";

const opened = {
  dateWorked: "2026-10-01",
  durationMinutes: 30,
  narrative: " Review lease ",
  narrativeLanguage: "cs",
  billable: true,
} satisfies ManualTimeEntryValues;
// What the form submits when nothing was edited.
const untouched = { ...opened, narrative: "Review lease" };

const edits: Partial<ManualTimeEntryValues>[] = [
  { dateWorked: "2026-10-02" },
  { durationMinutes: 45 },
  { narrative: "Review schedule" },
  { narrative: "" },
  { narrativeLanguage: null },
  { billable: false },
  { durationMinutes: 45, billable: false },
];

describe("changedTimeEntryValues", () => {
  test("an untouched form changes nothing", () => {
    expect(changedTimeEntryValues(opened, untouched)).toEqual({});
  });

  test.each(edits)("only the edited fields are sent (%j)", (edit) => {
    expect(changedTimeEntryValues(opened, { ...untouched, ...edit })).toEqual(
      edit,
    );
  });
});

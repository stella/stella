import { describe, expect, test } from "bun:test";

import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";
import {
  changedTimeEntryValues,
  emptyTimeEntryValues,
} from "@/components/billing/manual-time-entry.logic";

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

describe("empty time entry values", () => {
  test("retains only the selected day and restores empty entry defaults", () => {
    for (const date of ["2024-02-29", "2026-09-30", "2026-12-31"]) {
      const saved = {
        ...emptyTimeEntryValues(date),
        durationMinutes: 75,
        narrative: "Drafting a submission",
        narrativeLanguage: "cs",
        billable: false,
      };
      const reset = emptyTimeEntryValues(saved.dateWorked);
      expect(reset).toEqual({
        dateWorked: date,
        durationMinutes: 0,
        narrative: "",
        narrativeLanguage: null,
        billable: true,
      });
      expect(saved.durationMinutes).toBe(75);
      expect(saved.narrativeLanguage).toBe("cs");
    }
  });

  test("returns independent defaults for each new entry", () => {
    const first = emptyTimeEntryValues("2026-09-30");
    const second = emptyTimeEntryValues("2026-09-30");
    expect(first).not.toBe(second);
    first.narrative = "Drafting a submission";
    first.durationMinutes = 30;
    expect(second.narrative).toBe("");
    expect(second.durationMinutes).toBe(0);
  });
});

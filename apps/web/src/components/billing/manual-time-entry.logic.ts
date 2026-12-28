import { TIME_ENTRY_BILLABLE_DEFAULT } from "@stll/api-contract/billing";

import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";

/** What the form holds before anything is entered for a new entry. */
export const emptyTimeEntryValues = (
  dateWorked: string,
): ManualTimeEntryValues => ({
  dateWorked,
  durationMinutes: 0,
  narrative: "",
  narrativeLanguage: null,
  billable: TIME_ENTRY_BILLABLE_DEFAULT,
});

/** Whether something is typed that says no duration yet, which a form must not
 *  drop unasked: its minutes alone look like nothing was entered. */
export const isUnreadDuration = (minutes: number, text: string | null) =>
  minutes === 0 && text !== null && text.trim() !== "";

/**
 * The values the person changed since the form opened. An edit sends only
 * these, so it never writes back a field someone else saved meanwhile.
 */
export const changedTimeEntryValues = (
  opened: ManualTimeEntryValues,
  submitted: ManualTimeEntryValues,
): Partial<ManualTimeEntryValues> => ({
  ...(submitted.dateWorked !== opened.dateWorked && {
    dateWorked: submitted.dateWorked,
  }),
  ...(submitted.durationMinutes !== opened.durationMinutes && {
    durationMinutes: submitted.durationMinutes,
  }),
  // The form trims what it submits.
  ...(submitted.narrative.trim() !== opened.narrative.trim() && {
    narrative: submitted.narrative,
  }),
  ...(submitted.narrativeLanguage !== opened.narrativeLanguage && {
    narrativeLanguage: submitted.narrativeLanguage,
  }),
  ...(submitted.billable !== opened.billable && {
    billable: submitted.billable,
  }),
});

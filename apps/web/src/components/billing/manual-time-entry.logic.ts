import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";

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
  ...(submitted.narrative !== opened.narrative.trim() && {
    narrative: submitted.narrative,
  }),
  ...(submitted.narrativeLanguage !== opened.narrativeLanguage && {
    narrativeLanguage: submitted.narrativeLanguage,
  }),
  ...(submitted.billable !== opened.billable && {
    billable: submitted.billable,
  }),
});

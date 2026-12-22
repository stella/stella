/** Refusal codes a client branches on instead of reading messages. */
export const DESKTOP_BILLING_DRAFT_REFUSAL_CODE = {
  organizationOff: "billing_drafts_off",
  consentRequired: "billing_draft_consent_required",
  /** The firm guideline binding changed while the request was prepared. */
  modeChanged: "billing_draft_mode_changed",
  /** A bound guideline file is past what the drafting prompt may carry. */
  contextTooLarge: "billing_draft_context_too_large",
  /** The caller may not create time entries, so no draft can become one. */
  timeEntryNotPermitted: "billing_draft_time_entry_not_permitted",
  /** A selected matter is not one the caller can record time on. */
  matterUnavailable: "billing_draft_matter_unavailable",
} as const;

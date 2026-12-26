/** Why the API refuses to approve, or return to draft, one time entry. */
export const TIME_APPROVAL_REFUSALS = [
  "not_found",
  "not_approver",
  "not_submitted",
  "wrong_status",
  "running_timer",
  "unpriced",
  "time_period_locked",
  "invalid_entry",
  "version_conflict",
] as const;

export type TimeApprovalRefusal = (typeof TIME_APPROVAL_REFUSALS)[number];

/**
 * Why the API refuses to return one time entry to draft: the approval
 * refusals a return can reach. Returning never prices, so never `unpriced`.
 */
export const TIME_RETURN_REFUSALS = [
  "not_found",
  "not_approver",
  "not_submitted",
  "wrong_status",
  "running_timer",
  "time_period_locked",
  "invalid_entry",
  "version_conflict",
] as const satisfies readonly TimeApprovalRefusal[];

export type TimeReturnRefusal = (typeof TIME_RETURN_REFUSALS)[number];

/** Why the API refuses to submit one draft for review. */
export const TIME_SUBMIT_REFUSALS = [
  "not_found",
  "wrong_status",
  "running_timer",
  "unpriced",
  "narrative_required",
  "time_period_locked",
  "invalid_entry",
] as const;

export type TimeSubmitRefusal = (typeof TIME_SUBMIT_REFUSALS)[number];

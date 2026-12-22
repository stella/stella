export const CONFLICT_CHECK_REFUSAL_CODE = {
  /** Only a reviewer may clear a potential conflict or an incomplete check, waive one, or replace a recorded decision. */
  reviewRequired: "conflict_check_review_required",
  /** Only the check's runner or a reviewer may change it. */
  writeRequired: "conflict_check_write_required",
  /** The decision changed since the caller read it. */
  decisionChanged: "conflict_check_decision_changed",
} as const;

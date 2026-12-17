/** Worst first, from a walk-away position to a minor concern. */
export const POSITION_SEVERITIES = [
  "blocker",
  "high",
  "medium",
  "low",
] as const;

export const POSITION_ISSUE_MAX_LENGTH = 256;
export const TRACKED_CHANGE_DISPOSITIONS = [
  "keep",
  "accept",
  "reject",
] as const;
export const REVIEW_EXPORT_FORMATS = ["xlsx", "docx", "csv"] as const;

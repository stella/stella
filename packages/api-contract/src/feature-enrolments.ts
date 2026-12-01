/**
 * Features a member turns on for themselves under Beta features. The API
 * feature registry binds this list to its self-serve entries in both
 * directions, so a feature cannot become self-serve without appearing here.
 * Beta Features lists them in this order.
 */
export const SELF_SERVE_FEATURE_IDS = [
  "time-billing",
  "activity-timeline",
  "local-agents",
] as const;

export type SelfServeFeatureId = (typeof SELF_SERVE_FEATURE_IDS)[number];

export const FEATURE_ENROLMENT_REFUSAL_CODE = {
  /** The feature requires another self-serve feature the caller has not turned on. */
  prerequisiteNotEnrolled: "feature_prerequisite_not_enrolled",
} as const;

export const DECISION_UNDECIDED_REASONS = [
  "no-backend",
  "below-floor",
  "failed",
  "refusal",
] as const;
export type DecisionUndecidedReason =
  (typeof DECISION_UNDECIDED_REASONS)[number];

export const DECISION_UNDECIDED_REASON_CODES = {
  "no-backend": "no_decision_model",
  "below-floor": "below_floor",
  failed: "failed",
  refusal: "refusal",
} as const satisfies Record<DecisionUndecidedReason, string>;

/**
 * Why a preview leaves a template's condition open: a reason a decision has
 * too, or that nobody was asked because the fill decides it.
 */
export const PREVIEW_UNDECIDED_REASON_CODES = {
  ...DECISION_UNDECIDED_REASON_CODES,
  "at-generation": "at_generation",
} as const;
export type PreviewUndecidedReason =
  keyof typeof PREVIEW_UNDECIDED_REASON_CODES;

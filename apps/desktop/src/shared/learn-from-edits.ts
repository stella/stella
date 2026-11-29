/**
 * Whether dictation learns from the speaker's own edits, as the native
 * snapshot reports it (`LearnFromEditsState` in `dictation_edits.rs`).
 */
export const LEARN_FROM_EDITS_STATES = [
  "off",
  "on",
  /** The organization turned it off; the speaker's choice is kept. */
  "turnedOffByOrganization",
  /** This computer cannot read the field a dictation went into. */
  "unsupported",
] as const;

export type LearnFromEditsState = (typeof LEARN_FROM_EDITS_STATES)[number];

/** The choice the speaker makes (`LearnFromEdits` in `dictation_edits.rs`). */
export type LearnFromEditsChoice = Extract<LearnFromEditsState, "off" | "on">;

export const isLearnFromEditsState = (
  value: unknown,
): value is LearnFromEditsState =>
  LEARN_FROM_EDITS_STATES.some((state) => state === value);

/**
 * Closed constants for the DOCX parser brake on `case_law_reconciliation_items`.
 * Leaf module with no DB or runtime imports so schema, store, adapters, and
 * tests share one definition without pulling telemetry or env validation.
 */

export const PARSER_BRAKE_REASON = {
  /** Written before the parser starts; a row left here after a process crash counts as a crash. */
  STARTED: "started",
  /** Single-process worker RSS limit hit by the file itself (not machine memory pressure). */
  MEMORY: "docx-brake:memory",
  /** Worker frame / output size limit hit by the file itself. */
  SIZE: "docx-brake:size",
  /** Per-call parser timeout hit by the file. */
  TIMEOUT: "docx-brake:timeout",
  /** Unexpected worker crash while parsing the file. */
  CRASH: "docx-brake:crash",
} as const;

export type ParserBrakeReason =
  (typeof PARSER_BRAKE_REASON)[keyof typeof PARSER_BRAKE_REASON];

export const PARSER_BRAKE_REASONS = [
  PARSER_BRAKE_REASON.STARTED,
  PARSER_BRAKE_REASON.MEMORY,
  PARSER_BRAKE_REASON.SIZE,
  PARSER_BRAKE_REASON.TIMEOUT,
  PARSER_BRAKE_REASON.CRASH,
] as const;

export type TerminalParserBrakeReason = Exclude<
  ParserBrakeReason,
  typeof PARSER_BRAKE_REASON.STARTED
>;

/** Attempts before a row is held by the brake for the current parser version. */
export const PARSER_BRAKE_THRESHOLDS = {
  [PARSER_BRAKE_REASON.MEMORY]: 1,
  [PARSER_BRAKE_REASON.SIZE]: 1,
  [PARSER_BRAKE_REASON.TIMEOUT]: 3,
  [PARSER_BRAKE_REASON.CRASH]: 3,
  [PARSER_BRAKE_REASON.STARTED]: 3,
} as const satisfies Record<ParserBrakeReason, number>;

/** Maximum DOCX brake-guarded parses per reconciliation tick. */
export const DOCX_BRAKE_MAX_ATTEMPTS_PER_TICK = 25;

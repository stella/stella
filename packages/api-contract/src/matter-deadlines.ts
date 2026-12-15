/**
 * Matter deadlines: a statutory period counted from a trigger date by the
 * deadline engine, recorded on a matter with where it came from. A computed
 * date is a proposal until a member confirms it; confirming files it as the
 * matter's deadline task. Shared by API and clients.
 */

/** Jurisdictions whose statutory counting rules matter deadlines apply. */
export const MATTER_DEADLINE_JURISDICTIONS = ["CZ", "SK"] as const;
export type MatterDeadlineJurisdiction =
  (typeof MATTER_DEADLINE_JURISDICTIONS)[number];

/** The units a statutory period is stated in. */
export const MATTER_DEADLINE_PERIOD_UNITS = [
  "day",
  "week",
  "month",
  "year",
] as const;
export type MatterDeadlinePeriodUnit =
  (typeof MATTER_DEADLINE_PERIOD_UNITS)[number];

export const MATTER_DEADLINE_STATUS = {
  PROPOSED: "proposed",
  CONFIRMED: "confirmed",
  DISMISSED: "dismissed",
} as const;
export type MatterDeadlineStatus =
  (typeof MATTER_DEADLINE_STATUS)[keyof typeof MATTER_DEADLINE_STATUS];
export const MATTER_DEADLINE_STATUSES = [
  MATTER_DEADLINE_STATUS.PROPOSED,
  MATTER_DEADLINE_STATUS.CONFIRMED,
  MATTER_DEADLINE_STATUS.DISMISSED,
] as const satisfies readonly MatterDeadlineStatus[];

/** Where a deadline came from: a quoted document passage or a member's word. */
export const MATTER_DEADLINE_SOURCE_TYPE = {
  DOCUMENT_EXCERPT: "document_excerpt",
  LAWYER_INSTRUCTION: "lawyer_instruction",
} as const;
export type MatterDeadlineSourceType =
  (typeof MATTER_DEADLINE_SOURCE_TYPE)[keyof typeof MATTER_DEADLINE_SOURCE_TYPE];
export const MATTER_DEADLINE_SOURCE_TYPES = [
  MATTER_DEADLINE_SOURCE_TYPE.DOCUMENT_EXCERPT,
  MATTER_DEADLINE_SOURCE_TYPE.LAWYER_INSTRUCTION,
] as const satisfies readonly MatterDeadlineSourceType[];

/**
 * How far the holiday calendar behind a computation is checked:
 * `verified` years are tested day by day against the statute, `upstream`
 * years come from the pinned public holiday export alone.
 */
export const MATTER_DEADLINE_HOLIDAY_COVERAGES = [
  "verified",
  "upstream",
] as const;
export type MatterDeadlineHolidayCoverage =
  (typeof MATTER_DEADLINE_HOLIDAY_COVERAGES)[number];

export const MATTER_DEADLINE_LIMITS = {
  labelMaxLength: 500,
  quoteMaxLength: 2000,
  instructionMaxLength: 2000,
  /** The longest period accepted in any unit; statutes state far shorter. */
  periodMaxAmount: 3660,
  /** Deadlines one matter keeps, proposed and decided together. */
  perMatter: 2000,
} as const;

/** A day the end date moved past: why that day does not count. */
export type MatterDeadlineShiftReason =
  | { type: "weekend" }
  | { type: "public_holiday"; names: string[] }
  | { type: "court_holiday"; names: string[] };

export type MatterDeadlineShift = {
  date: string;
  reason: MatterDeadlineShiftReason;
};

/** What the deadline engine was asked and what it answered. */
export type MatterDeadlineComputation = {
  jurisdiction: MatterDeadlineJurisdiction;
  triggerDate: string;
  period: { amount: number; unit: MatterDeadlinePeriodUnit };
  /** The day the period ends before moving past non-working days. */
  nominalEndDate: string;
  /** The last day of the period, on a working day. */
  computedDate: string;
  /** Non-working days the end moved past, from the nominal end onward. */
  shifts: MatterDeadlineShift[];
  /** The counting rule's statutory basis as the engine states it. */
  ruleSource: string;
  holidayCoverage: MatterDeadlineHolidayCoverage;
};

/** The provision that sets the period, at the version applied. */
export type MatterDeadlineProvision = {
  statuteId: string;
  provisionId: string;
  appliedVersion: string;
  jurisdiction: string;
};

/** A referenced row that may have been deleted or hidden since. */
export type MatterDeadlineReference =
  { type: "available"; id: string } | { type: "unavailable" };

export type MatterDeadlineSource =
  | {
      type: typeof MATTER_DEADLINE_SOURCE_TYPE.DOCUMENT_EXCERPT;
      document: MatterDeadlineReference;
      version: MatterDeadlineReference;
      quote: string;
      /** UTF-16 offsets of the quote in that version's text, end exclusive. */
      span: { start: number; end: number };
    }
  | {
      type: typeof MATTER_DEADLINE_SOURCE_TYPE.LAWYER_INSTRUCTION;
      instruction: string;
    };

export type MatterDeadline = {
  id: string;
  workspaceId: string;
  label: string;
  status: MatterDeadlineStatus;
  computation: MatterDeadlineComputation;
  provision: MatterDeadlineProvision | null;
  source: MatterDeadlineSource;
  proposedByUserId: string | null;
  proposedAt: string;
  /** Who confirmed or dismissed it; null while proposed. */
  decidedByUserId: string | null;
  decidedAt: string | null;
  /** The deadline task a confirmation filed; deleting it deletes this deadline. */
  taskId: string | null;
};

/** A matter's deadlines, soonest first. */
export type MatterDeadlineList = { deadlines: MatterDeadline[] };

/** Why a deadline was refused; each names what to do next in its hint. */
export const MATTER_DEADLINE_REFUSAL_CODE = {
  /** The trigger date is not a calendar day. */
  triggerDateInvalid: "matter_deadline_trigger_date_invalid",
  /** The holiday calendar does not cover the days the period needs. */
  dateOutsideCalendar: "matter_deadline_date_outside_calendar",
  /** The period cannot be counted from the trigger date. */
  periodOutOfRange: "matter_deadline_period_out_of_range",
  /** The quoted document is not a readable document of this matter. */
  documentNotFound: "matter_deadline_document_not_found",
  /** The document has no extracted text to quote yet. */
  documentTextUnavailable: "matter_deadline_document_text_unavailable",
  /** The quote is not in the document's current text. */
  quoteNotFound: "matter_deadline_quote_not_found",
  /** The provision is not in the legislation corpus at that version. */
  provisionNotFound: "matter_deadline_provision_not_found",
  /** The version is held, but gave no structure to look the provision up in. */
  provisionUnchecked: "matter_deadline_provision_unchecked",
  /** No such deadline on this matter. */
  notFound: "matter_deadline_not_found",
  /** The deadline was already confirmed or dismissed. */
  notProposed: "matter_deadline_not_proposed",
  /** The matter holds as many deadlines as it may. */
  limitReached: "matter_deadline_limit_reached",
} as const;

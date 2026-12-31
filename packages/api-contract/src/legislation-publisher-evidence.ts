/** A publisher assertion, distinct from a derived lifecycle or validity window. */
export type LegislationPublisherInForceEvidence =
  | { status: "stated"; value: boolean; locator: string }
  | { status: "not-stated"; locator: string };

/**
 * Every non-applicability date meaning carried in `publisherEvidence.dates`.
 * Shared with the `legislation_applicability_dates` trigger parity test so a
 * new meaning cannot silently empty the derived column.
 */
export const LEGISLATION_PUBLISHER_NON_APPLICABILITY_DATE_MEANING_TYPES = [
  "publication",
  "adoption",
  "entry-into-force",
  "end-of-validity",
  "other",
] as const;

export type LegislationPublisherDateMeaning =
  | {
      type:
        | "publication"
        | "adoption"
        | "entry-into-force"
        | "applicability"
        | "end-of-validity";
    }
  | { type: "other"; publisherCode: string };

/** One validated applicability entry derived into `legislation_documents.applicability_dates`. */
export type LegislationApplicabilityDateEntry = {
  on: string;
  scope: "work" | "provision";
  part?: string;
};

/**
 * One validated entry of `legislation_documents.validity_end_dates`: the last
 * day of the whole act, or of one part. `part` holds the publisher's own note:
 * for the act, what ended it; for a part, which one.
 */
export type LegislationValidityEndDateEntry = {
  on: string;
  scope: "work" | "provision";
  part?: string;
};

export type LegislationPublisherDateScope =
  { type: "work" } | { type: "provision"; rawLocator: string };

/**
 * The lexical value survives normalization failures and publisher sentinels.
 * A work-level date alone does not establish every provision's applicability.
 */
export type LegislationPublisherDateEvidence = {
  meaning: LegislationPublisherDateMeaning;
  lexicalValue: string;
  normalizedDate: string | null;
  scope: LegislationPublisherDateScope;
  /** Publisher resource, field path, or other source locator for this assertion. */
  locator: string;
  annotation?: string;
  language?: string;
};

export type LegislationPublisherEvidence = {
  inForce: LegislationPublisherInForceEvidence;
  dates: readonly LegislationPublisherDateEvidence[];
};

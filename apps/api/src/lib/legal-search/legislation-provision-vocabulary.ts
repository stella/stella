import { WORDING_MISS } from "@stll/api-contract/legal-resolve";

/**
 * The closed vocabulary a batch provision read answers each of its entries
 * in.
 *
 * Here rather than beside the tool because a projection declares it too, and
 * shared API lib code may not import a handler or MCP slice.
 */
export const PROVISION_STATUS = {
  /** The entry that carries wording. */
  found: "found",
  /** No work in the corpus has that ELI. */
  notFound: "not_found",
  /** The work exists; no consolidation of it covers the requested date. */
  uncoveredDate: "uncovered_date",
  /** The consolidation exists; it carries no block under that anchor. */
  provisionNotFound: "provision_not_found",
  /** The source permits displaying the wording but bars derived AI use. */
  textWithheld: "text_withheld",
  /** The consolidation exists; its structure gave nothing to look in. */
  unavailable: "unavailable",
  /** The entry itself did not parse, so nothing was looked up for it. */
  invalid: "invalid",
} as const;

export const PROVISION_UNCOVERED_DATE_REASONS = Object.values(WORDING_MISS);

/**
 * Why an entry carries no wording, given an entry that parsed. Five distinct
 * answers because the next call differs: an unknown ELI is a search, a date no
 * consolidation covers is a different date, an anchor the consolidation does
 * not carry is a different anchor, a consolidation without readable structure
 * is a read of its text, and a source that bars derived AI use will never
 * answer whatever the caller changes.
 *
 * `invalid` is not here: it carries the entry's own issues instead of a
 * subject, because the subject is what failed to parse. `uncovered_date`
 * also carries its `reason` (`WORDING_MISS`).
 */
export const PROVISION_ABSENCE_STATUSES = [
  PROVISION_STATUS.notFound,
  PROVISION_STATUS.uncoveredDate,
  PROVISION_STATUS.provisionNotFound,
  PROVISION_STATUS.textWithheld,
  PROVISION_STATUS.unavailable,
] as const;

/** Derived, so the outcome list and the branch lists cannot drift apart. */
export const PROVISION_READ_STATUSES = [
  PROVISION_STATUS.found,
  ...PROVISION_ABSENCE_STATUSES,
  PROVISION_STATUS.invalid,
] as const;

/**
 * How far a term a provision defines reaches: the whole act, or only the
 * part, title, division or provision its qualifier names.
 */
export const DEFINED_TERM_SCOPE = { act: "act", local: "local" } as const;

export type DefinedTermScope =
  (typeof DEFINED_TERM_SCOPE)[keyof typeof DEFINED_TERM_SCOPE];

export const DEFINED_TERM_SCOPES = [
  DEFINED_TERM_SCOPE.act,
  DEFINED_TERM_SCOPE.local,
] as const satisfies readonly DefinedTermScope[];

/**
 * Provisions above which a defined term is generic for its act: it is
 * reported with its count only, since a few anchors out of hundreds place
 * nothing.
 */
export const DEFINED_TERM_GENERIC_PROVISIONS = 40;
/** Provision anchors one defined term lists. */
export const DEFINED_TERM_USED_IN_MAX = 12;
/** Terms one read lists as defined by it. */
export const DEFINES_TERMS_MAX = 10;
/** Terms defined elsewhere one read lists as used by it. */
export const USES_TERMS_MAX = 10;

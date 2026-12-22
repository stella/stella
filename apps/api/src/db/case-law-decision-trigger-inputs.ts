/**
 * The `case_law_decisions` values other state is derived from, and for what.
 * One list: the citation graph's resolution write
 * (`decision-resolution-write.ts`) snapshots and diffs the resolution
 * entries, the write-owner lint confines writes to their columns, and the
 * projection's change trigger reads the `projection` entries.
 *
 * A key is a Drizzle column name of the table; the resolution write, which
 * reads the table, holds every one to it, so renaming or dropping a column
 * fails to compile there. This module imports nothing, so the lint loads the
 * list without the schema. `read` says which part of the value matters: the
 * value, one JSON field of it, whether a nested JSON flag is true, or only
 * whether it is set.
 */
const CASE_LAW_DECISION_INPUT_PURPOSES = [
  /** Resolution reads it on the decision a citation may resolve to. */
  "resolution-holder",
  /**
   * Resolution reads it to pick which version of a judgment a link opens,
   * and for nothing else: it decides no other judgment's links.
   */
  "resolution-version",
  /** Resolution reads it on the decision that cites. */
  "resolution-citing",
  /**
   * The citation statistics count by it, on the decision and its neighbours:
   * the columns `case_law_citation_stats_decision_update` fires on.
   */
  "citation-statistics",
  /** The corpus projection reads it. */
  "projection",
] as const;

export type CaseLawDecisionInputPurpose =
  (typeof CASE_LAW_DECISION_INPUT_PURPOSES)[number];

/**
 * The purposes whose columns only `writeDecisionResolution` writes: all but
 * the projection, which follows any write by its own trigger.
 */
type ResolutionWritePurpose = Exclude<
  CaseLawDecisionInputPurpose,
  "projection"
>;

export const isResolutionWritePurpose = (
  purpose: CaseLawDecisionInputPurpose,
): purpose is ResolutionWritePurpose => purpose !== "projection";

type CaseLawDecisionInputRead =
  | { kind: "value" }
  | { kind: "json-field"; field: string }
  | { kind: "json-flag"; field: string; flag: string }
  | { kind: "presence" };

type CaseLawDecisionInputEntry = {
  column: string;
  read: CaseLawDecisionInputRead;
  purposes: readonly CaseLawDecisionInputPurpose[];
};

const VALUE = { kind: "value" } as const;
const HOLDER = ["resolution-holder"] as const;
const COUNTED_HOLDER = ["resolution-holder", "citation-statistics"] as const;
const COUNTED_HOLDER_AND_CITING = [
  "resolution-holder",
  "resolution-citing",
  "citation-statistics",
] as const;
const HOLDER_AND_CITING = ["resolution-holder", "resolution-citing"] as const;

/**
 * `parser_version` is left out on purpose: resolution reads it only where an
 * identifier retype applies, which the resolution write derives from the
 * retype list (`identifier-retypes.ts`) instead of diffing every re-parse.
 */
export const CASE_LAW_DECISION_INPUTS = [
  { column: "sourceId", read: VALUE, purposes: COUNTED_HOLDER },
  { column: "citationKey", read: VALUE, purposes: HOLDER },
  { column: "docketFamilyKey", read: { kind: "presence" }, purposes: HOLDER },
  { column: "ecli", read: VALUE, purposes: HOLDER },
  { column: "court", read: VALUE, purposes: HOLDER },
  { column: "decisionType", read: VALUE, purposes: HOLDER },
  { column: "languageGroupKey", read: VALUE, purposes: HOLDER },
  // A removed decision answers no citation (`resolvableHolderSql`) and leaves
  // its group's rulings.
  {
    column: "redactedAt",
    read: { kind: "presence" },
    purposes: COUNTED_HOLDER,
  },
  // A retired copy leaves its canonical decision to answer, and its group's
  // rulings. Only the alias triggers set it.
  { column: "retiredAt", read: { kind: "presence" }, purposes: HOLDER },
  {
    column: "metadata",
    read: { kind: "json-field", field: "sheetNumber" },
    purposes: HOLDER,
  },
  // The listing-only marker: a version held with its text takes a judgment's
  // links before one without (`publishedHolderSql`).
  {
    column: "metadata",
    read: {
      kind: "json-flag",
      field: "_stellaPartialObservation",
      flag: "isListingOnly",
    },
    purposes: ["resolution-version", "citation-statistics"],
  },
  { column: "country", read: VALUE, purposes: COUNTED_HOLDER_AND_CITING },
  { column: "language", read: VALUE, purposes: HOLDER_AND_CITING },
  { column: "decisionDate", read: VALUE, purposes: COUNTED_HOLDER_AND_CITING },
] as const satisfies readonly CaseLawDecisionInputEntry[];

/** One listed input, its column one of the listed names. */
export type CaseLawDecisionInput = (typeof CASE_LAW_DECISION_INPUTS)[number];

type ResolutionInput<Input> = Input extends {
  purposes: readonly (infer Purpose)[];
}
  ? Extract<Purpose, ResolutionWritePurpose> extends never
    ? never
    : Input
  : never;

/** Written only by the resolution write, though not diffed as inputs. */
export const CASE_LAW_DECISION_RESOLUTION_WRITE_EXTRA_COLUMNS = [
  /** The row's identity. */
  "id",
  /** Read through the identifier retypes. */
  "parserVersion",
] as const;

/** Columns only `writeDecisionResolution` writes. */
export type CaseLawDecisionResolutionColumn =
  | ResolutionInput<(typeof CASE_LAW_DECISION_INPUTS)[number]>["column"]
  | (typeof CASE_LAW_DECISION_RESOLUTION_WRITE_EXTRA_COLUMNS)[number];

/** The inputs one purpose reads. */
export const caseLawDecisionInputsFor = (
  purpose: CaseLawDecisionInputPurpose,
): readonly CaseLawDecisionInput[] =>
  CASE_LAW_DECISION_INPUTS.filter((input) => {
    const purposes: readonly CaseLawDecisionInputPurpose[] = input.purposes;
    return purposes.includes(purpose);
  });

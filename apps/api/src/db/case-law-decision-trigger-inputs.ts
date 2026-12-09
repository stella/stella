/**
 * The `case_law_decisions` values other state is derived from, and for what.
 * One list: the citation graph's resolution write
 * (`decision-resolution-write.ts`) snapshots and diffs the resolution
 * entries, the write-owner lint confines writes to their columns, and the
 * projection's change trigger reads the `projection` entries.
 *
 * A key is a Drizzle column of the table, so renaming or dropping one fails
 * to compile here. `read` says which part of the value matters: the value,
 * one JSON field of it, or only whether it is set.
 */
import type { caseLawDecisions } from "@/api/db/schema";

/** A column of `case_law_decisions`, by its Drizzle name. */
export type CaseLawDecisionColumn = keyof typeof caseLawDecisions.$inferSelect;

export const CASE_LAW_DECISION_INPUT_PURPOSES = [
  /** Resolution reads it on the decision a citation may resolve to. */
  "resolution-holder",
  /** Resolution reads it on the decision that cites. */
  "resolution-citing",
  /** The corpus projection reads it. */
  "projection",
] as const;

export type CaseLawDecisionInputPurpose =
  (typeof CASE_LAW_DECISION_INPUT_PURPOSES)[number];

type ResolutionPurpose = Extract<
  CaseLawDecisionInputPurpose,
  `resolution-${string}`
>;

export type CaseLawDecisionInputRead =
  | { kind: "value" }
  | { kind: "json-field"; field: string }
  | { kind: "presence" };

export type CaseLawDecisionInput = {
  column: CaseLawDecisionColumn;
  read: CaseLawDecisionInputRead;
  purposes: readonly CaseLawDecisionInputPurpose[];
};

const VALUE = { kind: "value" } as const;
const HOLDER = ["resolution-holder"] as const;
const HOLDER_AND_CITING = ["resolution-holder", "resolution-citing"] as const;

/**
 * `parser_version` is left out on purpose: resolution reads it only where an
 * identifier retype applies, which the resolution write derives from the
 * retype list (`identifier-retypes.ts`) instead of diffing every re-parse.
 */
export const CASE_LAW_DECISION_INPUTS = [
  { column: "sourceId", read: VALUE, purposes: HOLDER },
  { column: "citationKey", read: VALUE, purposes: HOLDER },
  { column: "docketFamilyKey", read: { kind: "presence" }, purposes: HOLDER },
  { column: "ecli", read: VALUE, purposes: HOLDER },
  { column: "court", read: VALUE, purposes: HOLDER },
  { column: "decisionType", read: VALUE, purposes: HOLDER },
  { column: "languageGroupKey", read: VALUE, purposes: HOLDER },
  {
    column: "metadata",
    read: { kind: "json-field", field: "sheetNumber" },
    purposes: HOLDER,
  },
  { column: "country", read: VALUE, purposes: HOLDER_AND_CITING },
  { column: "language", read: VALUE, purposes: HOLDER_AND_CITING },
  { column: "decisionDate", read: VALUE, purposes: HOLDER_AND_CITING },
] as const satisfies readonly CaseLawDecisionInput[];

type ResolutionInput<Input> = Input extends {
  purposes: readonly (infer Purpose)[];
}
  ? Extract<Purpose, ResolutionPurpose> extends never
    ? never
    : Input
  : never;

/** Written only by the resolution write, though not diffed as inputs. */
export const CASE_LAW_DECISION_RESOLUTION_WRITE_EXTRA_COLUMNS = [
  /** The row's identity. */
  "id",
  /** Read through the identifier retypes. */
  "parserVersion",
] as const satisfies readonly CaseLawDecisionColumn[];

/** Columns only `writeDecisionResolution` writes. */
export type CaseLawDecisionResolutionColumn =
  | ResolutionInput<(typeof CASE_LAW_DECISION_INPUTS)[number]>["column"]
  | (typeof CASE_LAW_DECISION_RESOLUTION_WRITE_EXTRA_COLUMNS)[number];

/** The inputs one purpose reads. */
export const caseLawDecisionInputsFor = (
  purpose: CaseLawDecisionInputPurpose,
): readonly CaseLawDecisionInput[] =>
  CASE_LAW_DECISION_INPUTS.filter((input: CaseLawDecisionInput) =>
    input.purposes.includes(purpose),
  );

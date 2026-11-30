import * as v from "valibot";

/**
 * The contract of the check a cloud chat turn runs on a `create-document`
 * draft (`draft-verification.ts`): what the verifier model must answer and
 * the verification the draft's tool result carries.
 */

export const DRAFT_FINDING_KINDS = [
  "party",
  "date",
  "amount",
  "defined_term",
  "signature_block",
  "missing_or_shortened_provision",
  "other",
] as const;

export const DRAFT_FINDING_FIXABILITY = {
  fixable: "fixable",
  needsUser: "needs_user",
} as const;

const FINDING_QUOTE_MAX_CHARS = 600;
const FINDING_PROBLEM_MAX_CHARS = 500;
const MAX_FINDINGS = 20;

const findingQuote = v.pipe(v.string(), v.maxLength(FINDING_QUOTE_MAX_CHARS));

const draftFindingSchema = v.strictObject({
  kind: v.picklist(DRAFT_FINDING_KINDS),
  fixability: v.picklist(Object.values(DRAFT_FINDING_FIXABILITY)),
  problem: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(FINDING_PROBLEM_MAX_CHARS),
  ),
  /** Verbatim from the sources; empty only when the sources are silent. */
  sourceQuote: findingQuote,
  /** Verbatim from the draft; empty only when the draft omits the point. */
  draftQuote: findingQuote,
});

export type DraftFinding = v.InferOutput<typeof draftFindingSchema>;

/** What the verifier model must answer, validated before anything uses it. */
export const draftVerifierOutputSchema = v.strictObject({
  findings: v.pipe(v.array(draftFindingSchema), v.maxLength(MAX_FINDINGS)),
});

export const DRAFT_VERIFICATION_STATUS = {
  notApplicable: "not_applicable",
  passed: "passed",
  revised: "revised",
  needsUser: "needs_user",
  failed: "failed",
} as const;

export const DRAFT_VERIFICATION_SKIP_REASONS = [
  // The turn read nothing the draft could be checked against.
  "no_sources",
  // The turn already spent its one verify-and-revise round.
  "round_used",
] as const;

export const DRAFT_VERIFICATION_FAILURE_REASONS = [
  "timeout",
  "model_error",
  "invalid_output",
] as const;

const findingList = v.pipe(
  v.array(draftFindingSchema),
  v.minLength(1),
  v.maxLength(MAX_FINDINGS),
);

/**
 * The verification a draft's tool result carries. `revised`: at least one
 * finding is fixable, so the model revises the draft once; `needs_user`:
 * every finding needs the user. Absent on a result the check has not run on
 * (a draft compiled before the check existed).
 */
export const draftVerificationSchema = v.variant("status", [
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.notApplicable),
    reason: v.picklist(DRAFT_VERIFICATION_SKIP_REASONS),
  }),
  v.strictObject({ status: v.literal(DRAFT_VERIFICATION_STATUS.passed) }),
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.revised),
    findings: findingList,
  }),
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.needsUser),
    findings: findingList,
  }),
  v.strictObject({
    status: v.literal(DRAFT_VERIFICATION_STATUS.failed),
    reason: v.picklist(DRAFT_VERIFICATION_FAILURE_REASONS),
  }),
]);

export type DraftVerification = v.InferOutput<typeof draftVerificationSchema>;

/** The key the verification rides under on a draft's tool output. */
export const DRAFT_VERIFICATION_OUTPUT_KEY = "verification";

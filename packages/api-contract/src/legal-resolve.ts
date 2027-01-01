import * as v from "valibot";

import { isDecisionTypeKind } from "./case-law-decision-types";
import { decisionReviewsSchema } from "./case-law-reviews";
import { DECISION_IDENTITY_MATCHES } from "./decision-query-intent";
import { LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE } from "./legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "./legislation-status";
import {
  exclusiveEndSchema,
  statedUntilSchema,
} from "./provision-wording-on-day";

export const WORDING_MISS = {
  beforeFirst: "before_first_wording",
  gap: "wording_gap",
  afterLast: "after_last_wording",
  unavailable: "no_stored_wording",
  publisherWindowInconsistent: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
} as const;

export const wordingDateSchema = v.picklist([
  "dated_wording",
  "date_unchecked",
]);
export const wordingCheckSchema = v.picklist([
  ...wordingDateSchema.options,
  "original_wording",
  "historical_record",
]);

/** Completeness concerns only the stated read. Null asOf means no date was tested. */
export const legalAnswerBasisSchema = v.strictObject({
  read: v.picklist([
    "decision_index",
    "act_identifier",
    "section_parser",
    "wordings",
    "provision",
    "document",
    "licence",
    "request",
  ]),
  scope: v.pipe(v.string(), v.maxLength(512)),
  asOf: v.nullable(v.pipe(v.string(), v.maxLength(32))),
  completeness: v.picklist(["complete", "partial", "unchecked"]),
  previousEndExclusive: v.optional(v.pipe(v.string(), v.maxLength(32))),
  nextStart: v.optional(v.pipe(v.string(), v.maxLength(32))),
  sourceDocument: v.optional(v.pipe(v.string(), v.maxLength(64))),
});
export type LegalAnswerBasis = v.InferOutput<typeof legalAnswerBasisSchema>;

/**
 * How far a served "not found" was read. The API and its clients roll out
 * separately, so an answer may come from another release: one that does not
 * state its basis was not shown to be complete.
 */
export const servedCompleteness = (
  served: unknown,
): LegalAnswerBasis["completeness"] => {
  const read = v.safeParse(legalAnswerBasisSchema, served);
  return read.success ? read.output.completeness : "unchecked";
};

const legalResolveCandidateSchema = v.strictObject({
  decisionId: v.string(),
  identifier: v.string(),
  label: v.string(),
  readerUrl: v.string(),
});

const otherCourtCandidateSchema = v.strictObject({
  ...legalResolveCandidateSchema.entries,
  court: v.string(),
  decisionDate: v.nullable(v.string()),
  decisionType: v.nullable(v.string()),
  subjectSummary: v.nullable(v.string()),
});

const otherCourtCandidatesSchema = v.optional(
  v.array(otherCourtCandidateSchema),
);

/**
 * A decision the number holds that is another kind than the one the
 * identifier names (an Advocate General's opinion under a bare number). It is
 * never the answer; the caller can resolve it by naming its kind or ECLI.
 */
const heldDecisionSchema = v.strictObject({
  ...legalResolveCandidateSchema.entries,
  // Validate the full publisher vocabulary without repeating its long list
  // of examples in both tools' advertised output schemas.
  kind: v.nullable(
    v.pipe(
      v.string(),
      v.rawTransform(({ dataset, addIssue, NEVER }) => {
        if (isDecisionTypeKind(dataset.value)) {
          return dataset.value;
        }
        addIssue({ message: "Unknown decision kind" });
        return NEVER;
      }),
    ),
  ),
  decisionDate: v.nullable(v.string()),
});

const legalResolveDecisionTextSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("readable"),
    charCount: v.number(),
  }),
  v.strictObject({
    status: v.literal("withheld"),
    reason: v.literal("licence"),
  }),
  v.strictObject({ status: v.literal("unavailable") }),
]);

const legalResolveDecisionAlternateSchema = v.strictObject({
  decisionId: v.string(),
  language: v.string(),
});

/** One of several provisions a statute citation may mean. */
const legalResolveProvisionCandidateSchema = v.strictObject({
  /** The consolidated version, as `consolidation_id` takes it. */
  consolidationId: v.string(),
  eli: v.string(),
  title: v.string(),
  section: v.string(),
  readerUrl: v.string(),
});

const legalResolveDocumentSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("decision"),
    decisionId: v.string(),
    identifier: v.string(),
    country: v.string(),
    caseNumber: v.string(),
    ecli: v.nullable(v.string()),
    court: v.string(),
    decisionDate: v.nullable(v.string()),
    language: v.string(),
    languageAlternates: v.array(legalResolveDecisionAlternateSchema),
    identityMatch: v.pipe(
      v.picklist(DECISION_IDENTITY_MATCHES),
      v.description("only_of_kind: others held"),
    ),
    readerUrl: v.string(),
    text: legalResolveDecisionTextSchema,
    appealReviews: decisionReviewsSchema,
  }),
  v.strictObject({
    kind: v.literal("provision"),
    inlineScriptWarning: v.optional(v.string()),
    documentId: v.string(),
    eli: v.string(),
    country: v.string(),
    title: v.string(),
    section: v.string(),
    readerUrl: v.string(),
    /**
     * The recorded window `[from, to)` of the wording read. It is no claim
     * that the act was in force: `documentStatus` is the publisher's.
     */
    versionValidFrom: v.nullable(v.string()),
    versionValidTo: exclusiveEndSchema,
    windowEnd: v.optional(statedUntilSchema),
    /**
     * The same window under its published name, for clients that list tools
     * from an earlier release. Remove it once output fields can be retired.
     */
    inForce: v.strictObject({
      from: v.nullable(v.string()),
      to: exclusiveEndSchema,
    }),
    documentStatus: v.picklist(LEGISLATION_DOCUMENT_STATUSES),
    wordingCheck: wordingCheckSchema,
    versionStatus: v.picklist([
      "current",
      "not_yet_in_force",
      "outdated",
      "date_unchecked",
      "status_unknown",
    ]),
    blocks: v.array(v.unknown()),
  }),
]);

/** A run of calendar years, both ends inclusive. */
const yearRangeSchema = v.strictObject({ from: v.number(), to: v.number() });

/**
 * What one source's reconciled listing says about a decision resolve did not
 * find, over the years the identifier allows it to carry (its filing or ECLI
 * year through the current year; every year the source holds when the
 * identifier names none).
 *
 * Reconciliation describes listing coverage only. Identifier matching is a separate read.
 */
const decisionAbsenceSourceVerdictSchema = v.variant("verdict", [
  v.strictObject({
    verdict: v.literal("listing_reconciled"),
    source: v.string(),
    sourceName: v.string(),
    years: yearRangeSchema,
  }),
  v.strictObject({
    verdict: v.literal("incomplete"),
    source: v.string(),
    sourceName: v.string(),
    years: yearRangeSchema,
    gapYears: v.array(
      v.strictObject({ year: v.number(), missing: v.number() }),
    ),
    unreconciledYears: v.array(yearRangeSchema),
  }),
  v.strictObject({
    verdict: v.literal("not_reconciled"),
    source: v.string(),
    sourceName: v.string(),
    reason: v.string(),
  }),
]);

/**
 * Why a decision is absent, as far as the reconciled publisher listings can
 * tell: one verdict per source that could hold the identifier (narrowed by
 * the court it names, or its docket register), as of the coverage snapshot.
 * `unavailable` when the snapshot could not be read.
 */
const decisionAbsenceCoverageSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("read"),
    asOf: v.string(),
    sources: v.array(decisionAbsenceSourceVerdictSchema),
  }),
  v.strictObject({ status: v.literal("unavailable") }),
]);

export type DecisionAbsenceCoverage = v.InferOutput<
  typeof decisionAbsenceCoverageSchema
>;
export type DecisionAbsenceSourceVerdict = v.InferOutput<
  typeof decisionAbsenceSourceVerdictSchema
>;

/** The shared wire result for statute and decision identity resolution. */
export const legalResolveResponseSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("resolved"),
    document: legalResolveDocumentSchema,
    otherCourtCandidates: otherCourtCandidatesSchema,
  }),
  v.strictObject({
    status: v.literal("not_found"),
    hint: v.optional(v.string()),
    basis: legalAnswerBasisSchema,
    reason: v.picklist([
      ...Object.values(WORDING_MISS),
      "promulgated_only",
      "unparsed_section",
      "document_unavailable",
      "unknown_document",
      "unknown_section",
      "no_exact_identity",
      "not_at_this_court",
      "court_unrecognized",
      "other_kind_held",
    ]),
    otherCourtCandidates: otherCourtCandidatesSchema,
    /** Set on `other_kind_held`: what the number holds instead. */
    heldDecisions: v.optional(v.array(heldDecisionSchema)),
    /** Set on every decision that was not found. */
    coverage: v.optional(decisionAbsenceCoverageSchema),
  }),
  v.strictObject({
    status: v.literal("ambiguous"),
    /** The decisions an identifier may mean; none for a statute citation. */
    candidates: v.array(legalResolveCandidateSchema),
    /** Set for a statute citation: the provisions it may mean. */
    provisionCandidates: v.optional(
      v.array(legalResolveProvisionCandidateSchema),
    ),
    /** More candidates exist than this bounded response can enumerate. */
    candidateSet: v.optional(v.literal("truncated")),
    otherCourtCandidates: otherCourtCandidatesSchema,
  }),
  v.strictObject({
    status: v.literal("incomplete_identifier"),
    missing: v.array(v.string()),
    otherCourtCandidates: otherCourtCandidatesSchema,
  }),
  v.strictObject({ status: v.literal("country_unavailable") }),
]);

// Keep the published decision envelope stable. Only citation resolution
// can return a provision with a wording limit or an inline script warning.
const [resolved, ...unresolved] = legalResolveResponseSchema.options;
const [decision, provision] = legalResolveDocumentSchema.options;
export const decisionResolveResponseSchema = v.variant("status", [
  v.strictObject({
    ...resolved.entries,
    document: v.variant("kind", [
      decision,
      v.omit(provision, ["windowEnd", "inlineScriptWarning"]),
    ]),
  }),
  ...unresolved,
]);

export type LegalResolveResponse = v.InferOutput<
  typeof legalResolveResponseSchema
>;

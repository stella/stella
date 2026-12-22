/**
 * AVT (Anchor Verification Tool) domain types, read off the list
 * verification API so a change to the wire shape surfaces here as a type
 * error. The claim states, the anchor-fact model and the review layer are
 * the investigative-methodology design of the original AVT prototype.
 */

import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import type {
  ClaimReview,
  ClaimVerdict,
  EvidenceFact,
  ListsRoutes,
  VerificationClaim,
  VerificationRun,
} from "@/features/avt/wire";
import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";

export type {
  ClaimReview,
  EvidenceFact,
  VerificationClaim,
  VerificationRun,
} from "@/features/avt/wire";

export type SampleCaseLoad =
  ListsRoutes["sample-case"]["post"]["response"][200];

export type VerificationRunStatus = VerificationRun["status"];
export type VerificationErrorCode = NonNullable<VerificationRun["errorCode"]>;
export type VerificationRunSummary =
  ListsRoutes["verifications"]["get"]["response"][200]["items"][number];

export type ClaimState = ClaimVerdict["state"];
export type ClaimType = VerificationClaim["type"];
type ClaimRef = VerificationClaim["refs"][number];
export type ClaimFactRelation = ClaimRef["rel"];
export type ClaimAnchor = VerificationClaim["anchor"];
export type RecordConflict = NonNullable<ClaimVerdict["recordConflict"]>;

export type FactId = EvidenceFact["factEntityId"];
/** A fact's footing: a document's record, only testimony, or no source. */
export type FactTier = VerificationRun["factStandings"][number]["tier"];
/** What a document is to a list's facts: a record or a person's account. */
export type SourceKind =
  ListsRoutes["source-documents"]["patch"]["body"]["sourceKind"];

export type ClaimReviewEvent =
  ListsRoutes["claim-reviews"]["post"]["body"]["event"];
/** A claim's latest re-check, beside the grade it replaced. */
export type ClaimRecheck = NonNullable<VerificationClaim["recheck"]>;
/** One reason a claim's grade may no longer stand on the list as it is now. */
export type StalenessReason = NonNullable<
  VerificationClaim["staleness"]
>[number];
export type StalenessReasonKind = StalenessReason["kind"];
export type ClaimReviewStatus = NonNullable<ClaimReview["status"]>;
export type ClaimOverrideState = NonNullable<ClaimReview["override"]>;

/** What a run took from the previous run of its document. */
export type RunCarryOver = NonNullable<VerificationRun["carryOver"]>;
/** A reviewed claim of the previous run whose decisions did not all come
 *  across. */
export type NotCarriedClaim = RunCarryOver["notCarried"][number];

/** Why a reviewed claim's decisions did not all come across. */
export const NOT_CARRIED_LABEL_KEYS = {
  "text-changed": "avt.runs.carryOver.outcomes.textChanged",
  "verdict-changed": "avt.runs.carryOver.outcomes.verdictChanged",
  unmatched: "avt.runs.carryOver.outcomes.unmatched",
  ambiguous: "avt.runs.carryOver.outcomes.ambiguous",
} as const satisfies Record<NotCarriedClaim["outcome"], TranslationKey>;

/** One page of a list's verification graph: documents, claims, facts and
 *  sources, and the links between them. */
export type VerificationGraphPage =
  ListsRoutes["verifications"]["graph"]["get"]["response"][200];

export type ReviewHistoryPage =
  ListsRoutes["claim-reviews"]["get"]["response"][200];
export type ReviewHistoryEntry = ReviewHistoryPage["items"][number];
export type ClaimDisposition = ReviewHistoryEntry["before"];
/** Every kind of action a claim's history holds: the reviewer actions sent
 *  as review events, and re-checks. */
export type ClaimReviewEventKind = ReviewHistoryEntry["kind"];

type ReviewStatusMeta = {
  labelKey: TranslationKey;
  tone: ReviewStatusTone;
  /** The status as an ICU select value (a select key cannot hold "-"). */
  selectKey: "reviewed" | "disputed" | "needsEvidence";
};

export const REVIEW_STATUS_META = {
  reviewed: {
    labelKey: "avt.review.status.reviewed",
    tone: "success",
    selectKey: "reviewed",
  },
  disputed: {
    labelKey: "avt.review.status.disputed",
    tone: "destructive",
    selectKey: "disputed",
  },
  "needs-evidence": {
    labelKey: "avt.review.status.needsEvidence",
    tone: "warning",
    selectKey: "needsEvidence",
  },
} as const satisfies Record<ClaimReviewStatus, ReviewStatusMeta>;

export const REVIEW_EVENT_KIND_LABEL_KEYS = {
  status: "avt.history.kinds.status",
  override: "avt.history.kinds.override",
  note: "common.notes",
  reopen: "avt.history.kinds.reopen",
  "record-conflict": "avt.history.kinds.recordConflict",
  "fact-link": "avt.history.kinds.factLink",
  recheck: "avt.history.kinds.recheck",
} as const satisfies Record<ClaimReviewEventKind, TranslationKey>;

export const isReviewEventKind = (
  value: string,
): value is ClaimReviewEventKind =>
  Object.hasOwn(REVIEW_EVENT_KIND_LABEL_KEYS, value);

/** Every kind of review action, in the label map's order. */
export const REVIEW_EVENT_KINDS = Object.keys(
  REVIEW_EVENT_KIND_LABEL_KEYS,
).filter(isReviewEventKind);

export type ListItem =
  ListsRoutes[":listId"]["items"]["get"]["response"][200]["items"][number];
export type FactDetails = NonNullable<ListItem["factDetails"]>;
type FactDetailsBody = ListsRoutes["item-fact-details"]["put"]["body"];
/** The details one edit sets; the ones it leaves out keep their stored value. */
export type FactDetailChanges = Pick<
  FactDetailsBody,
  "confidence" | "interpretationNote" | "scoring"
>;
export type FactConfidence = NonNullable<FactDetails["confidence"]>;
export type FactDatePrecision = NonNullable<FactDetails["occurredOnPrecision"]>;

export type GenerationRunSummary =
  ListsRoutes[":listId"]["generations"]["get"]["response"][200]["items"][number];
export type GenerationRunErrorCode = NonNullable<
  GenerationRunSummary["errorCode"]
>;

export const CONFIDENCE_LABEL_KEYS = {
  high: "common.high",
  medium: "common.medium",
  low: "common.low",
} as const satisfies Record<FactConfidence, TranslationKey>;

export const FACT_CONFIDENCES = keysOf(CONFIDENCE_LABEL_KEYS);

/** A confidence as a phrase that stands alone in a row ("High confidence"). */
export const CONFIDENCE_PHRASE_KEYS = {
  high: "avt.anchorFacts.confidenceLevels.high",
  medium: "avt.anchorFacts.confidenceLevels.medium",
  low: "avt.anchorFacts.confidenceLevels.low",
} as const satisfies Record<FactConfidence, TranslationKey>;

type StateMeta<S extends ClaimState> = {
  state: S;
  labelKey: TranslationKey;
  chipKey: TranslationKey;
};

export const STATE_META = {
  supported: {
    state: "supported",
    labelKey: "avt.states.supported.label",
    chipKey: "avt.states.supported.chip",
  },
  tension: {
    state: "tension",
    labelKey: "avt.states.tension.label",
    chipKey: "avt.states.tension.chip",
  },
  contradicted: {
    state: "contradicted",
    labelKey: "avt.states.contradicted.label",
    chipKey: "avt.states.contradicted.chip",
  },
  nocover: {
    state: "nocover",
    labelKey: "avt.states.nocover.label",
    chipKey: "avt.states.nocover.chip",
  },
  recordconflict: {
    state: "recordconflict",
    labelKey: "avt.states.recordconflict.label",
    chipKey: "avt.states.recordconflict.chip",
  },
  notverifiable: {
    state: "notverifiable",
    labelKey: "avt.states.notverifiable.label",
    chipKey: "avt.states.notverifiable.chip",
  },
} as const satisfies { [S in ClaimState]: StateMeta<S> };

export const CLAIM_OVERRIDE_STATES = Object.values(STATE_META)
  .map(({ state }) => state)
  .filter(
    (state) => state !== "recordconflict",
  ) satisfies readonly ClaimOverrideState[];

true satisfies Exclude<
  ClaimOverrideState,
  (typeof CLAIM_OVERRIDE_STATES)[number]
> extends never
  ? true
  : never;

type ClaimTypeMeta = {
  type: ClaimType;
  labelKey: TranslationKey;
  verifiable: boolean;
  hintKey: TranslationKey;
};

export const CLAIM_TYPE_META = {
  fact: {
    type: "fact",
    labelKey: "common.fact",
    verifiable: true,
    hintKey: "avt.claimTypes.fact.hint",
  },
  opinion: {
    type: "opinion",
    labelKey: "avt.claimTypes.opinion.label",
    verifiable: false,
    hintKey: "avt.claimTypes.opinion.hint",
  },
  unverifiable: {
    type: "unverifiable",
    labelKey: "avt.claimTypes.unverifiable.label",
    verifiable: false,
    hintKey: "avt.claimTypes.unverifiable.hint",
  },
} as const satisfies Record<ClaimType, ClaimTypeMeta>;

export const RUN_STATUS_LABEL_KEYS = {
  queued: "common.queued",
  running: "avt.runs.status.running",
  completed: "common.verified",
  failed: "common.failed",
} as const satisfies Record<VerificationRunStatus, TranslationKey>;

export const RUN_STATUS_TONES = {
  queued: "neutral",
  running: "neutral",
  completed: "success",
  failed: "destructive",
} as const satisfies Record<VerificationRunStatus, ReviewStatusTone>;

export const RUN_ERROR_KEYS = {
  pin_unresolved: "avt.runs.errors.pinUnresolved",
  pin_content_changed: "avt.runs.errors.pinContentChanged",
  unsupported_format: "avt.runs.errors.unsupportedFormat",
  no_text: "avt.runs.errors.noText",
  ai_unavailable: "avt.runs.errors.aiUnavailable",
  extraction_failed: "avt.runs.errors.extractionFailed",
  grading_failed: "avt.runs.errors.gradingFailed",
  enqueue_failed: "avt.runs.errors.enqueueFailed",
  run_limit_reached: "errors.apiCodes.usageLimitExceeded",
  internal: "avt.runs.errors.internal",
  access_revoked: "avt.runs.errors.accessRevoked",
} as const satisfies Record<VerificationErrorCode, TranslationKey>;

/** Why a fact extraction failed, in words a reviewer can act on. */
export const EXTRACTION_ERROR_KEYS = {
  source_unavailable: "avt.extraction.errors.sourceUnavailable",
  unsupported_format: "avt.extraction.errors.unsupportedFormat",
  no_text: "avt.extraction.errors.noText",
  ai_unavailable: "avt.extraction.errors.aiUnavailable",
  extraction_failed: "avt.extraction.errors.extractionFailed",
  enqueue_failed: "avt.extraction.errors.enqueueFailed",
  access_revoked: "avt.extraction.errors.accessRevoked",
  run_limit_reached: "errors.apiCodes.usageLimitExceeded",
  internal: "avt.extraction.errors.internal",
} as const satisfies Record<GenerationRunErrorCode, TranslationKey>;

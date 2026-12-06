import type { SharedTextRuleId } from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import type { SafeId } from "@/api/lib/branded-types";
import type {
  EvidenceRetryClass,
  EvidenceRetryHoldReason,
} from "@/api/lib/case-law/failure-evidence-retry-values";

import type { ReplayFailure } from "./replay-failure";

export type FailureEvidenceIdentity = {
  sourceId: SafeId<"caseLawSource">;
  recordIdentity: string;
  payloadHash: string;
  errorType: string;
};

type FailureEvidenceAdmissionIdentity = FailureEvidenceIdentity & {
  claimId: string;
  observationOrder: bigint;
  targetRuleVersion: number | null;
};

export type FailureEvidenceReservation = FailureEvidenceAdmissionIdentity & {
  utcDay: string;
};

export type FailureEvidenceClaim = FailureEvidenceAdmissionIdentity & {
  /** Stored rule marker the claim fences, even when dispatch is automatic. */
  retryRuleVersion: number | null;
  attempt: number;
  readmissions: number;
  retryClass: EvidenceRetryClass;
};

export type FailureEvidenceSettlement =
  | { type: "applied" }
  | { type: "retry" }
  | {
      type: "held";
      reason: EvidenceRetryHoldReason;
      refusal?: { ruleId: SharedTextRuleId; version: number };
    };

export type FailureEvidenceReplayOutcome =
  "applied" | "blocked" | "retryable" | "retry-exhausted" | "superseded";

export type FailureEvidenceDispatchStop = "killed" | "time-limit";

export type FailureEvidenceReplayResult =
  | { outcome: FailureEvidenceReplayOutcome; failure?: ReplayFailure }
  | { stopped: FailureEvidenceDispatchStop };

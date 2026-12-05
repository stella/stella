import type { SharedTextRuleId } from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import type { SafeId } from "@/api/lib/branded-types";
import type {
  EvidenceRetryClass,
  EvidenceRetryHoldReason,
} from "@/api/lib/case-law/failure-evidence-retry-values";

export type FailureEvidenceIdentity = {
  sourceId: SafeId<"caseLawSource">;
  recordIdentity: string;
  payloadHash: string;
  errorType: string;
};

export type FailureEvidenceClaim = FailureEvidenceIdentity & {
  claimId: string;
  observationOrder: bigint;
  targetRuleVersion: number | null;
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

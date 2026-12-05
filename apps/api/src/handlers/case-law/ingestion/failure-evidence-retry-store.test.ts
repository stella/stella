import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { toSafeId } from "@/api/lib/branded-types";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_HOLD_REASON,
  EVIDENCE_RETRY_STATE,
} from "@/api/lib/case-law/failure-evidence-retry-values";

import {
  failureEvidenceClaimPredicate,
  failureEvidenceDuePredicate,
  failureEvidenceRetryAfterAttempt,
} from "./failure-evidence-retry-store";
import { BACKGROUND_REPLAY_LIMITS } from "./replay-enrolment";

const sourceId = toSafeId<"caseLawSource">(
  "018f408f-df16-7f10-bc11-2240f999aa77",
);
const now = Date.UTC(2026, 11, 5);
const query = (condition: SQL | undefined) =>
  new PgDialect().sqlToQuery(condition ?? panic("Missing retry ownership"));

describe("failure evidence retry eligibility", () => {
  test("baseline enables classified failures and leaves permanent refusals parked", () => {
    const { sql, params } = query(
      failureEvidenceDuePredicate({
        sourceId,
        now,
        versions: SHARED_TEXT_RULE_BASELINE_VERSIONS,
      }),
    );
    expect(params).toContain(EVIDENCE_RETRY_CLASS.TRANSIENT);
    expect(params).toContain(EVIDENCE_RETRY_CLASS.INTERNAL);
    expect(params).not.toContain(EVIDENCE_RETRY_CLASS.PERMANENT);
    expect(params).not.toContain(EVIDENCE_RETRY_CLASS.UNCLASSIFIED);
    expect(sql).not.toContain('"refused_text_rule"');
    expect(sql).not.toContain('"payload"');
  });

  test("an advanced version can release only a named refusal with an older identity", () => {
    const target = sharedTextRuleVersion(RTF_RESIDUE_RULE_ID, null) + 1;
    const { sql, params } = query(
      failureEvidenceDuePredicate({
        sourceId,
        now,
        versions: { [RTF_RESIDUE_RULE_ID]: target },
      }),
    );
    expect(params).toContain(RTF_RESIDUE_RULE_ID);
    expect(params).toContain(target);
    expect(params).toContain(EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED);
    expect(params).toContain(EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL);
    expect(params).not.toContain(EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT);
    expect(sql).toMatch(
      /coalesce\([^)]*"refused_text_rule_version"[^)]*\) < /u,
    );
    expect(sql).toMatch(/coalesce\([^)]*"retry_rule_version"[^)]*\) < /u);
    expect(sql).not.toContain('"payload"');
  });

  test("a full source budget only admits claims already charged on this UTC day", () => {
    const utcDay = "2026-12-05";
    const { sql, params } = query(
      failureEvidenceDuePredicate({ sourceId, now, phase: "reserved", utcDay }),
    );
    expect(params).toContain(utcDay);
    expect(params).toContain(EVIDENCE_RETRY_STATE.RESERVED);
    expect(sql).toContain('"case_law_replay_evidence_daily_rows"."budget_day"');
    expect(sql).toContain('"case_law_replay_evidence_daily_rows"."claim_id"');
    expect(sql).toContain('"observation_order"::text');
    expect(sql).not.toContain('"payload"');
  });

  test("ownership fences an exact source, observation, attempt and target", () => {
    const { sql, params } = query(
      failureEvidenceClaimPredicate({
        sourceId,
        claimId: "retained-claim",
        recordIdentity: "district-court:24-cv-1532",
        payloadHash: "112f3a",
        errorType: "parse-exception",
        observationOrder: 91n,
        retryClass: EVIDENCE_RETRY_CLASS.INTERNAL,
        targetRuleVersion: null,
        attempt: 2,
        readmissions: 1,
      }),
    );
    for (const column of [
      "source_id",
      "record_identity",
      "payload_hash",
      "error_type",
      "observation_order",
      "retry_claim_order",
      "retry_attempts",
      "retry_readmissions",
    ]) {
      expect(sql).toContain(`"${column}" =`);
    }
    expect(sql).toContain('"retry_rule_version" IS NOT DISTINCT FROM');
    expect(params).toContain(EVIDENCE_RETRY_STATE.RESERVED);
  });
});

describe("failure evidence retry ladder", () => {
  const {
    maxRowAttempts,
    maxRowReadmissions,
    rowReadmissionDelayMs,
    rowRetryBaseMs,
  } = BACKGROUND_REPLAY_LIMITS;

  test("retry waits on the existing backoff before the cap", () => {
    expect(
      failureEvidenceRetryAfterAttempt({ attempt: 2, readmissions: 0 }, now),
    ).toEqual({
      retryState: EVIDENCE_RETRY_STATE.WAITING,
      retryAt: new Date(now + rowRetryBaseMs * 2),
      retryClaimOrder: null,
      retryHoldReason: null,
    });
  });

  test("exhausted attempts allow a finite number of delayed readmissions", () => {
    for (
      let readmissions = 0;
      readmissions < maxRowReadmissions;
      readmissions++
    ) {
      expect(
        failureEvidenceRetryAfterAttempt(
          { attempt: maxRowAttempts, readmissions },
          now,
        ),
      ).toEqual({
        retryState: EVIDENCE_RETRY_STATE.WAITING,
        retryAt: new Date(now + rowReadmissionDelayMs),
        retryAttempts: 0,
        retryReadmissions: readmissions + 1,
        retryClaimOrder: null,
        retryHoldReason: null,
      });
    }
    expect(
      failureEvidenceRetryAfterAttempt(
        { attempt: maxRowAttempts, readmissions: maxRowReadmissions },
        now,
      ),
    ).toEqual({
      retryState: EVIDENCE_RETRY_STATE.HELD,
      retryAt: null,
      retryClaimOrder: null,
      retryHoldReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
    });
  });
});

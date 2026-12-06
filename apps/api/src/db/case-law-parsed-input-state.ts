/**
 * `case_law_decisions.parsed_input_state`, introduced by migration
 * 20261101224034_case_law_parsed_input_state: whether the parse stored for a
 * decision was made from its current input. A trigger derives it on every
 * write through `case_law_parsed_input_state()`, the one owner of that
 * comparison; rows written before the trigger stay NULL until a backfill
 * derives them.
 *
 * The background replay's lag probe reads it through the index below: a
 * caught-up source answers from a few index pages instead of from every row.
 */
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { SHARED_TEXT_RULE_BASELINE_EPOCH } from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import type { OnlineIndexDeclaration } from "./online-ddl";
import type { OnlineStepIntroduction } from "./online-migration-connection";

export const CASE_LAW_REPLAY_PENDING_INDEX = {
  introducedBy: {
    type: "code",
    owner: "src/db/case-law-parsed-input-state.ts",
  },
  createSql:
    'CREATE INDEX CONCURRENTLY "case_law_decisions_replay_pending_idx" ON public."case_law_decisions" USING btree ("source_id", "parser_version", "parsed_input_state", "id") WHERE "source_raw_s3_key" IS NOT NULL AND "redacted_at" IS NULL',
  definitionBody:
    "ON public.case_law_decisions USING btree (source_id, parser_version, parsed_input_state, id) WHERE ((source_raw_s3_key IS NOT NULL) AND (redacted_at IS NULL))",
  isUnique: false,
  name: "case_law_decisions_replay_pending_idx",
  tableName: "case_law_decisions",
} as const satisfies OnlineIndexDeclaration & {
  introducedBy: OnlineStepIntroduction;
};

// The DDL and all range scans must render the same literal expression.
const sharedTextRuleBaselineSql = String(SHARED_TEXT_RULE_BASELINE_EPOCH);
const sharedTextRuleEpochIndexExpression = `COALESCE(shared_text_rule_epoch, ${sharedTextRuleBaselineSql})`;

/** A missing epoch stands for the baseline without adding bytes to each row. */
export const storedDecisionSharedTextRuleEpoch = (column: SQLWrapper) =>
  sql<number>`COALESCE(${column}, ${sql.raw(sharedTextRuleBaselineSql)})`;

/** The shared-rule replay and metadata-only passes use the same epoch range. */
export const CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX = {
  introducedBy: "20261206052118_shared_text_rule_replay_identity",
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_shared_rule_epoch_idx" ON public."case_law_decisions" USING btree (source_id, ${sharedTextRuleEpochIndexExpression}, id) WHERE redacted_at IS NULL`,
  definitionBody: `ON public.case_law_decisions USING btree (source_id, ${sharedTextRuleEpochIndexExpression}, id) WHERE (redacted_at IS NULL)`,
  isUnique: false,
  name: "case_law_decisions_shared_rule_epoch_idx",
  tableName: "case_law_decisions",
} as const satisfies OnlineIndexDeclaration & {
  introducedBy: OnlineStepIntroduction;
};

/** Source-scoped retained evidence retry admission and census. */
export const CASE_LAW_EVIDENCE_RETRY_DUE_INDEX = {
  introducedBy: "20261206052119_case_law_evidence_retry",
  createSql:
    'CREATE INDEX CONCURRENTLY "case_law_failure_evidence_retry_due_idx" ON public."case_law_ingestion_failure_evidence" USING btree ("source_id", "retry_class", "retry_state", "retry_at" ASC NULLS FIRST, "observation_order")',
  definitionBody:
    "ON public.case_law_ingestion_failure_evidence USING btree (source_id, retry_class, retry_state, retry_at NULLS FIRST, observation_order)",
  isUnique: false,
  name: "case_law_failure_evidence_retry_due_idx",
  tableName: "case_law_ingestion_failure_evidence",
} as const satisfies OnlineIndexDeclaration & {
  introducedBy: OnlineStepIntroduction;
};

/** A bounded page over only the legacy envelopes still awaiting classification. */
export const CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX = {
  introducedBy: "20261206052120_case_law_evidence_record_retry",
  createSql: `CREATE INDEX CONCURRENTLY "case_law_legacy_refusal_unchecked_idx" ON public."case_law_ingestion_failure_evidence" USING btree ("source_id", "record_identity", "payload_hash", "error_type") WHERE "legacy_refusal_checked_at" IS NULL AND "refused_text_rule" IS NULL AND "retry_class" = 'unclassified'`,
  definitionBody:
    "ON public.case_law_ingestion_failure_evidence USING btree (source_id, record_identity, payload_hash, error_type) WHERE ((legacy_refusal_checked_at IS NULL) AND (refused_text_rule IS NULL) AND (retry_class = 'unclassified'::text))",
  isUnique: false,
  name: "case_law_legacy_refusal_unchecked_idx",
  tableName: "case_law_ingestion_failure_evidence",
} as const satisfies OnlineIndexDeclaration & {
  introducedBy: OnlineStepIntroduction;
};

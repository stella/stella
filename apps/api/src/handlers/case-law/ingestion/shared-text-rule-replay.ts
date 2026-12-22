import {
  and,
  eq,
  inArray,
  lt,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";

import { PLAIN_TEXT_QUARANTINE_ID_PATTERN } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  PLAIN_TEXT_CONTROL_CHARACTER_RULE_VERSION,
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  SHARED_TEXT_RULE_IDS,
  sharedTextRuleEpoch,
  type SharedTextRuleId,
  sharedTextRuleReplayAudiences,
  sharedTextRuleVersion,
  type SharedTextRuleVersionVector,
  STORED_PLAIN_TEXT_CONTROL_CHARACTERS,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { anyOf } from "@/api/db/predicates";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawIngestionFailureEvidence,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { recordReplayMaintenanceAuditEvent } from "@/api/lib/legal-search/case-law-replay-audit";

const hasTextRuleMarker = (text: SQLWrapper) =>
  sql<boolean>`coalesce(
    strpos(${text}, chr(92)) > 0 OR strpos(${text}, '{') > 0 OR strpos(${text}, '}') > 0
      OR length(translate(${text}, ${STORED_PLAIN_TEXT_CONTROL_CHARACTERS}, '')) < length(${text}),
    false
  )`;

const lacksPublisherIdentity = (id: SQLWrapper) =>
  sql<boolean>`(${id} IS NULL OR ${id} ~ ${PLAIN_TEXT_QUARANTINE_ID_PATTERN})`;

const rtfCondition = () => {
  const recorded = sql`${caseLawDecisions.sharedTextRuleEvidence} ->> ${RTF_RESIDUE_RULE_ID}`;
  const capturedVersion = sql`${caseLawDecisions.sharedTextRuleVersions} ->> ${RTF_RESIDUE_RULE_ID}`;
  // A v1 "absent" only covered braces and backslashes.
  const hasCoverage = sql<boolean>`coalesce(
    ${recorded} IN ('present', 'absent')
    AND (${capturedVersion})::integer >= ${PLAIN_TEXT_CONTROL_CHARACTER_RULE_VERSION},
    false
  )`;
  const inlineInput = caseLawDecisions.sourceRaw;
  // A captured envelope digest and a decision's source fingerprint identify
  // different bytes. An anonymous refusal is uncertainty within its source,
  // so only decisions with no publisher identity need the conservative replay.
  // Scalar lookups retain their row keys. EXISTS can hash evidence across
  // sources even when the enclosing replay probe needs at most one decision.
  const unboundRefusal = sql<boolean>`${lacksPublisherIdentity(caseLawDecisions.sourceDocumentId)} AND coalesce((
    SELECT true
    FROM ${caseLawIngestionFailureEvidence}
    WHERE ${caseLawIngestionFailureEvidence.sourceId} = ${caseLawDecisions.sourceId}
      AND ${lacksPublisherIdentity(caseLawIngestionFailureEvidence.sourceDocumentId)}
      AND ${caseLawIngestionFailureEvidence.refusedTextRule} = ${RTF_RESIDUE_RULE_ID}
    LIMIT 1
  ), false)`;
  const unknown = sql<boolean>`(NOT ${hasCoverage} AND ${inlineInput} IS NULL) OR (${unboundRefusal})`;
  const candidate = sql<boolean>`CASE
    WHEN (${unknown}) OR ${recorded} = 'present' THEN true
    WHEN ${hasTextRuleMarker(sql`concat_ws(
      ' ', ${caseLawDecisions.fulltext}, ${caseLawDecisions.caseNumber},
      ${caseLawDecisions.court}, ${caseLawDecisions.ecli}, ${caseLawDecisions.decisionType}
    )`)} THEN true
    WHEN NOT ${hasCoverage} AND (${hasTextRuleMarker(inlineInput)} OR strpos(${inlineInput}, '&') > 0) THEN true
    WHEN EXISTS (
      SELECT 1
      FROM jsonb_path_query(${caseLawDecisions.metadata}, 'strict $.** ? (@.type() == "string")') AS metadata(value)
      WHERE ${hasTextRuleMarker(sql`metadata.value #>> '{}'`)}
    ) THEN true
    ELSE coalesce((
      SELECT true
      FROM ${caseLawIngestionFailureEvidence}
      WHERE ${caseLawIngestionFailureEvidence.sourceId} = ${caseLawDecisions.sourceId}
        AND ${caseLawIngestionFailureEvidence.sourceDocumentId} = ${caseLawDecisions.sourceDocumentId}
        AND ${caseLawIngestionFailureEvidence.refusedTextRule} = ${RTF_RESIDUE_RULE_ID}
      LIMIT 1
    ), false)
  END`;
  return { candidate, unknown };
};

type RuleCondition =
  (() => { candidate: SQL; unknown: SQL }) | "full-population";

const RULE_CONDITIONS: Record<SharedTextRuleId, RuleCondition> = {
  [RTF_RESIDUE_RULE_ID]: rtfCondition,
};

export const sharedTextRuleReplayStrategy = (rule: SharedTextRuleId) =>
  RULE_CONDITIONS[rule] === "full-population"
    ? "full-population"
    : "stored-condition";

const sharedRuleWork = (
  target: SharedTextRuleVersionVector,
  rejectionEpoch?: number | SQLWrapper,
) => {
  const targetEpoch = sharedTextRuleEpoch(target);
  const scopes = [];
  const candidates = [];
  const unknowns = [];
  for (const rule of SHARED_TEXT_RULE_IDS) {
    const baseline = sharedTextRuleVersion(
      rule,
      SHARED_TEXT_RULE_BASELINE_VERSIONS,
    );
    const version = sharedTextRuleVersion(rule, target);
    if (version === baseline) {
      continue;
    }
    const storedVersion = sql<number>`coalesce(
      (${caseLawDecisions.sharedTextRuleVersions} ->> ${rule})::integer,
      ${baseline}
    )`;
    const audience = anyOf(
      sharedTextRuleReplayAudiences(rule, version).map((declaration) =>
        and(
          lt(storedVersion, declaration.version),
          // At this floor or above, a monotonic historical target must have
          // included this declaration, even if all other rules were current.
          rejectionEpoch === undefined
            ? undefined
            : lt(
                sql<number>`${rejectionEpoch}`,
                targetEpoch - version + declaration.version,
              ),
          inArray(caseLawSources.adapterKey, declaration.sources),
        ),
      ),
    );
    const scope = and(
      lt(storedVersion, version),
      sql<boolean>`EXISTS (
        SELECT 1 FROM ${caseLawSources}
        WHERE ${caseLawSources.id} = ${caseLawDecisions.sourceId}
          AND ${audience}
      )`,
    );
    const condition = ruleCondition(rule);
    scopes.push(scope);
    candidates.push(and(scope, condition.candidate));
    unknowns.push(and(scope, condition.unknown));
  }
  return {
    pending: anyOf(scopes) ?? sql`false`,
    candidate: anyOf(candidates) ?? sql`false`,
    unknown: anyOf(unknowns) ?? sql`false`,
  };
};

const ruleCondition = (rule: SharedTextRuleId) => {
  const condition = RULE_CONDITIONS[rule];
  return condition === "full-population"
    ? { candidate: sql`true`, unknown: sql`true` }
    : condition();
};

export const olderSharedTextRule = (
  kind: "replay" | "metadata-only",
  target = SHARED_TEXT_RULE_CURRENT_VERSIONS,
  rejectionEpoch?: number | SQLWrapper,
) => {
  const epoch = sharedTextRuleEpoch(target);
  if (epoch === SHARED_TEXT_RULE_BASELINE_EPOCH) {
    return sql`false`;
  }
  const { pending, candidate } = sharedRuleWork(target, rejectionEpoch);
  return (
    and(
      lt(
        storedDecisionSharedTextRuleEpoch(caseLawDecisions.sharedTextRuleEpoch),
        epoch,
      ),
      kind === "replay" ? candidate : and(pending, sql`NOT (${candidate})`),
    ) ?? sql`false`
  );
};

type AdvanceSharedTextRuleMetadataOptions = {
  sourceId: SafeId<"caseLawSource">;
  decisionId: SafeId<"caseLawDecision">;
  receiptId: string;
  completedAt: Date;
  target?: SharedTextRuleVersionVector;
};

/**
 * The rows a metadata-only step may stamp: settled, at an older rule epoch
 * with nothing for the rule to change, and with their text shown. A redacted
 * or withdrawn row is closed to every replay step, this one included: it
 * keeps the rule versions it has, and is neither scheduled nor counted as
 * work. The step's selection and its write both read this one condition.
 */
export const sharedRuleMetadataAdmissible = (
  target: SharedTextRuleVersionVector,
) =>
  and(
    decisionTextShownSql(caseLawDecisions),
    eq(
      caseLawDecisions.corpusMirrorStatus,
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
    ),
    olderSharedTextRule("metadata-only", target),
  );

/** Recheck the no-replay proof after the caller locks the chosen decision. */
export const advanceStoredSharedTextRuleMetadata = async (
  tx: Transaction,
  {
    sourceId,
    decisionId,
    receiptId,
    completedAt,
    target = SHARED_TEXT_RULE_CURRENT_VERSIONS,
  }: AdvanceSharedTextRuleMetadataOptions,
) => {
  const proof = replayWrite(caseLawDecisions, {
    sharedTextRuleEpoch: sharedTextRuleEpoch(target),
    sharedTextRuleVersions: target,
    updatedAt: sql`${caseLawDecisions.updatedAt}`,
  });
  const advanced = await tx
    .update(caseLawDecisions)
    .set(proof.set)
    .where(
      and(
        proof.setWhere,
        eq(caseLawDecisions.id, decisionId),
        eq(caseLawDecisions.sourceId, sourceId),
        sharedRuleMetadataAdmissible(target),
      ),
    )
    .returning({
      parserVersion: caseLawDecisions.parserVersion,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
    });
  if (advanced.length > 0) {
    await recordReplayMaintenanceAuditEvent(tx, {
      sourceId,
      action: "receipt-applied",
      resourceId: receiptId,
      details: { status: "completed" },
      createdAt: completedAt,
    });
  }
  return advanced;
};

type SharedTextRuleBacklogOptions = {
  sourceId: SafeId<"caseLawSource">;
  target: SharedTextRuleVersionVector;
};

/** A prospective epoch reads the indexed range without enabling the rule. */
export const buildSharedTextRuleBacklogQuery = (
  tx: Pick<Transaction, "select">,
  { sourceId, target }: SharedTextRuleBacklogOptions,
) => {
  const { pending, candidate, unknown } = sharedRuleWork(target);
  const available = sql`${caseLawDecisions.sourceRawS3Key} IS NOT NULL`;
  // sql-perf-allow: index case_law_decisions_shared_rule_epoch_idx
  return tx
    .select({
      unknownCoverage: sql<string>`count(*) FILTER (WHERE ${unknown})::text`,
      metadataOnly: sql<string>`count(*) FILTER (WHERE NOT (${candidate}))::text`,
      replayable: sql<string>`count(*) FILTER (WHERE ${candidate} AND ${available})::text`,
      needsRawCapture: sql<string>`count(*) FILTER (WHERE ${candidate} AND NOT (${available}))::text`,
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        // Closed rows are no rule's work (`sharedRuleMetadataAdmissible`).
        decisionTextShownSql(caseLawDecisions),
        lt(
          storedDecisionSharedTextRuleEpoch(
            caseLawDecisions.sharedTextRuleEpoch,
          ),
          sharedTextRuleEpoch(target),
        ),
        pending,
      ),
    );
};

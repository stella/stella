import { panic, Result } from "better-result";
import { and, asc, eq, isNull, sql } from "drizzle-orm";

import {
  RTF_RESIDUE_RULE_ID,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { sha256Hex } from "@stll/sha256/bun";

import { caseLawIngestionFailureEvidence as evidence } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { EVIDENCE_RETRY_CLASS } from "@/api/lib/case-law/failure-evidence-retry-values";
import { transitionRetainedEvidenceRetry } from "@/api/lib/db/transitions";
import { LIMITS } from "@/api/lib/limits";
import { isRecord } from "@/api/lib/type-guards";

import type { FailureEvidenceIdentity } from "./failure-evidence-retry-types";
import { FAILURE_EVIDENCE_VERSION } from "./pipeline/failure-evidence";

type LegacyFailureScope = Pick<FailureEvidenceIdentity, "sourceId"> & {
  now: number;
};
const uncheckedFor = (sourceId: FailureEvidenceIdentity["sourceId"]) =>
  and(
    eq(evidence.sourceId, sourceId),
    sql`${evidence.retryClass} = 'unclassified'`,
    isNull(evidence.refusedTextRule),
    isNull(evidence.legacyRefusalCheckedAt),
  );

export const hasPendingLegacyFailureEvidenceClassification = async (
  tx: Transaction,
  sourceId: FailureEvidenceIdentity["sourceId"],
) =>
  (
    await tx
      .select({ pending: sql`1` })
      .from(evidence)
      .where(uncheckedFor(sourceId))
      .limit(1)
  ).length !== 0;

/** Historical messages and general rejection tags cannot identify the rule. */
const hasTypedLegacyRtfRefusal = (payload: string | null, digest: string) => {
  if (payload === null || sha256Hex(payload) !== digest) {
    return false;
  }
  const parsed = Result.try({
    try: (): unknown => JSON.parse(payload),
    catch: () => null,
  });
  if (
    parsed.isErr() ||
    !isRecord(parsed.value) ||
    parsed.value["version"] !== FAILURE_EVIDENCE_VERSION
  ) {
    return false;
  }
  const record = parsed.value["record"];
  if (!isRecord(record)) {
    return false;
  }
  const supplement = record["supplement"];
  let document: unknown;
  if (record["type"] === "decision") {
    document = record["decision"];
  } else if (record["type"] === "supplement" && isRecord(supplement)) {
    document = supplement["document"];
  }
  const outcome = isRecord(document) ? document["plainTextOutcome"] : undefined;
  return (
    isRecord(outcome) &&
    outcome["type"] === "item_build_failed" &&
    isRecord(outcome["error"]) &&
    outcome["error"]["reason"] === "rtf-syntax"
  );
};

/** Check just one retained envelope within the existing per-input byte limit. */
export const backfillLegacyFailureEvidenceRefusals = async (
  tx: Transaction,
  { sourceId, now }: LegacyFailureScope,
): Promise<{ checked: 0 | 1; classified: 0 | 1 }> => {
  const unchecked = uncheckedFor(sourceId);
  const row = (
    await tx
      .select({
        recordIdentity: evidence.recordIdentity,
        payloadHash: evidence.payloadHash,
        errorType: evidence.errorType,
        observationOrder: evidence.observationOrder,
        payload: sql<string | null>`CASE
      WHEN octet_length(${evidence.payload}) <= ${LIMITS.corpusPayloadMaxDecompressedBytes}
      THEN ${evidence.payload} ELSE NULL END`,
      })
      .from(evidence)
      .where(unchecked)
      .orderBy(
        asc(evidence.recordIdentity),
        asc(evidence.payloadHash),
        asc(evidence.errorType),
      )
      .limit(1)
  ).at(0);
  if (row === undefined) {
    return { checked: 0, classified: 0 };
  }
  const known = hasTypedLegacyRtfRefusal(row.payload, row.payloadHash);
  const predicate =
    and(
      unchecked,
      eq(evidence.recordIdentity, row.recordIdentity),
      eq(evidence.payloadHash, row.payloadHash),
      eq(evidence.errorType, row.errorType),
      eq(evidence.observationOrder, row.observationOrder),
    ) ?? panic("Legacy evidence classification has no predicate");
  const changed = await transitionRetainedEvidenceRetry({
    tx,
    evidence,
    predicate,
    values: {
      legacyRefusalCheckedAt: new Date(now),
      ...(known
        ? {
            refusedTextRule: RTF_RESIDUE_RULE_ID,
            refusedTextRuleVersion: sharedTextRuleVersion(
              RTF_RESIDUE_RULE_ID,
              null,
            ),
            retryClass: EVIDENCE_RETRY_CLASS.PERMANENT,
          }
        : {}),
    },
  });
  return changed
    ? { checked: 1, classified: known ? 1 : 0 }
    : { checked: 0, classified: 0 };
};

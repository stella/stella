import { and, eq, isNull, lt, not, or, sql } from "drizzle-orm";

import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  SHARED_TEXT_RULE_IDS,
  sharedTextRuleEpoch,
  sharedTextRuleVersion,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

export const hasPendingSharedTextRuleVersion =
  SHARED_TEXT_RULE_CURRENT_EPOCH > SHARED_TEXT_RULE_BASELINE_EPOCH;

const needsRawForSharedTextRule = (
  target: SharedTextRuleVersionVector,
  evidence: "present-or-unknown" | "unknown",
) =>
  or(
    ...SHARED_TEXT_RULE_IDS.map((rule) => {
      const rowEvidence = sql`${caseLawDecisions.sharedTextRuleEvidence} ->> ${rule}`;
      return and(
        lt(
          sql<number>`coalesce(
            (${caseLawDecisions.sharedTextRuleVersions} ->> ${rule})::integer,
            ${sharedTextRuleVersion(rule, SHARED_TEXT_RULE_BASELINE_VERSIONS)}
          )`,
          sharedTextRuleVersion(rule, target),
        ),
        // Absence is an explicit proof. Legacy and incomplete projections
        // must not advance when the rule's input could have been discarded.
        evidence === "unknown"
          ? sql`coalesce(${rowEvidence}, 'unknown') = 'unknown'`
          : sql`${rowEvidence} IS DISTINCT FROM 'absent'`,
      );
    }),
  ) ?? sql`false`;

export const olderSharedTextRule = (kind: "replay" | "metadata-only") => {
  if (!hasPendingSharedTextRuleVersion) {
    return sql`false`;
  }
  const needsRaw = needsRawForSharedTextRule(
    SHARED_TEXT_RULE_CURRENT_VERSIONS,
    "present-or-unknown",
  );
  return and(
    lt(caseLawDecisions.sharedTextRuleEpoch, SHARED_TEXT_RULE_CURRENT_EPOCH),
    kind === "replay" ? needsRaw : not(needsRaw),
  );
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
  const needsRaw = needsRawForSharedTextRule(target, "present-or-unknown");
  const unknownCoverage = needsRawForSharedTextRule(target, "unknown");
  const available = sql`${caseLawDecisions.sourceRawS3Key} IS NOT NULL`;
  // sql-perf-allow: index case_law_decisions_shared_rule_epoch_idx
  return tx
    .select({
      unknownCoverage: sql<string>`count(*) FILTER (WHERE ${unknownCoverage})::text`,
      metadataOnly: sql<string>`count(*) FILTER (WHERE NOT (${needsRaw}))::text`,
      replayable: sql<string>`count(*) FILTER (WHERE ${needsRaw} AND ${available})::text`,
      needsRawCapture: sql<string>`count(*) FILTER (WHERE ${needsRaw} AND NOT (${available}))::text`,
    })
    .from(caseLawDecisions)
    .where(
      and(
        eq(caseLawDecisions.sourceId, sourceId),
        isNull(caseLawDecisions.redactedAt),
        lt(caseLawDecisions.sharedTextRuleEpoch, sharedTextRuleEpoch(target)),
      ),
    );
};

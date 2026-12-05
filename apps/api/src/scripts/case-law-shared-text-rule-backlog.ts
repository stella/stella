import { panic } from "better-result";
import { and, eq, lt, sql } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX } from "@/api/db/case-law-parsed-input-state";
import {
  caseLawIngestionFailureEvidence,
  caseLawSources,
} from "@/api/db/schema";
import { buildSharedTextRuleBacklogQuery } from "@/api/handlers/case-law/ingestion/shared-text-rule-replay";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { readOnlineIndexesReady } from "@/api/lib/db/online-index-readiness";

const [requestedSource, ...extra] = Bun.argv.slice(2);
const source = Object.values(ADAPTER_KEYS).find(
  (key) => key === requestedSource,
);
if (source === undefined || extra.length > 0) {
  process.stderr.write(
    "Provide exactly one registered case-law adapter key.\n",
  );
  process.exit(2);
}

const rule = RTF_RESIDUE_RULE_ID;
const proposedVersion =
  sharedTextRuleVersion(rule, SHARED_TEXT_RULE_CURRENT_VERSIONS) + 1;
const target = {
  ...SHARED_TEXT_RULE_CURRENT_VERSIONS,
  [rule]: proposedVersion,
};
const { ingestionDb } = await openCaseLawReadOnlySession({
  boundedRead: {
    laneWaitMs: 2000,
    statementTimeoutMs: 5000,
    transactionTimeoutMs: 10_000,
    idleInTransactionTimeoutMs: 5000,
    lockTimeoutMs: 1000,
    signal: AbortSignal.timeout(12_000),
  },
});
const result = await ingestionDb(async (tx) => {
  if (
    !(await readOnlineIndexesReady(tx, [CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX]))
  ) {
    return { type: "index-pending" } as const;
  }
  const decisionSource = (
    await tx
      .select({ id: caseLawSources.id })
      .from(caseLawSources)
      .where(eq(caseLawSources.adapterKey, source))
      .limit(1)
  ).at(0);
  if (!decisionSource) {
    return { type: "source-absent" } as const;
  }
  const decisionCounts = (
    await buildSharedTextRuleBacklogQuery(tx, {
      sourceId: decisionSource.id,
      target,
    })
  ).at(0);
  if (!decisionCounts) {
    return panic("Shared-rule backlog aggregate did not return a row");
  }
  const refusalCounts = (
    await tx
      .select({
        typedEvidence: sql<string>`count(*) FILTER (
          WHERE ${and(
            eq(caseLawIngestionFailureEvidence.refusedTextRule, rule),
            lt(
              caseLawIngestionFailureEvidence.refusedTextRuleVersion,
              proposedVersion,
            ),
          )}
        )::text`,
        unclassifiedEvidence: sql<string>`count(*) FILTER (
          WHERE ${caseLawIngestionFailureEvidence.refusedTextRule} IS NULL
        )::text`,
      })
      .from(caseLawIngestionFailureEvidence)
      .where(eq(caseLawIngestionFailureEvidence.sourceId, decisionSource.id))
  ).at(0);
  if (!refusalCounts) {
    return panic("Shared-rule refusal aggregate did not return a row");
  }
  return { type: "estimate", decisionCounts, refusalCounts } as const;
});

process.stdout.write(
  `${JSON.stringify({ source, rule, proposedVersion, ...result })}\n`,
);
process.exit(result.type === "estimate" ? 0 : 1);

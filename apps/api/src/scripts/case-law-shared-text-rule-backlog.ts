import { panic } from "better-result";
import { eq } from "drizzle-orm";

import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { Temporal } from "@stll/time";

import {
  CASE_LAW_EVIDENCE_RETRY_DUE_INDEX,
  CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX,
  CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX,
} from "@/api/db/case-law-parsed-input-state";
import { caseLawSources } from "@/api/db/schema";
import { readSharedRuleReplayProgress } from "@/api/handlers/case-law/ingestion/background-replay-store";
import { buildFailureEvidenceRetryBacklogQuery } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-store";
import { REPLAY_ENROLMENT } from "@/api/handlers/case-law/ingestion/replay-enrolment";
import {
  buildSharedTextRuleBacklogQuery,
  sharedTextRuleReplayStrategy,
} from "@/api/handlers/case-law/ingestion/shared-text-rule-replay";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readOnlineIndexesReady } from "@/api/lib/db/online-index-readiness";

const [source, ...extra] = Bun.argv.slice(2);
if (
  source === undefined ||
  !Object.hasOwn(REPLAY_ENROLMENT, source) ||
  extra.length > 0
) {
  process.stderr.write(
    "Provide exactly one registered case-law replay source key.\n",
  );
  process.exit(2);
}

const rule = RTF_RESIDUE_RULE_ID;
const currentVersion = sharedTextRuleVersion(
  rule,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
);
const proposedVersion = currentVersion + 1;
const target = {
  ...SHARED_TEXT_RULE_CURRENT_VERSIONS,
  [rule]: proposedVersion,
};
const { rootDb } = await openCaseLawReadOnlySession({
  reads: "interactive",
  boundedRead: {
    laneWaitMs: 2000,
    statementTimeoutMs: 5000,
    transactionTimeoutMs: 10_000,
    idleInTransactionTimeoutMs: 5000,
    lockTimeoutMs: 1000,
    signal: AbortSignal.timeout(12_000),
  },
});
// Replay receipts are owner-only. Keep their census in the bounded read-only transaction.
const result = await withAggregateTransaction(rootDb, async (tx) => {
  if (
    !(await readOnlineIndexesReady(tx, [
      CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX,
      CASE_LAW_EVIDENCE_RETRY_DUE_INDEX,
      CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX,
    ]))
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
  const scope = {
    sourceId: decisionSource.id,
    now: Temporal.Now.instant().epochMilliseconds,
  };
  // The census groups all evidence, including held rows, while due counts
  // use the same predicates and clock as replay admission.
  const current = await buildFailureEvidenceRetryBacklogQuery(tx, {
    ...scope,
    versions: SHARED_TEXT_RULE_CURRENT_VERSIONS,
  });
  const prospective = await buildFailureEvidenceRetryBacklogQuery(tx, {
    ...scope,
    versions: target,
  });
  const replayProgress = await readSharedRuleReplayProgress(tx, {
    sourceId: decisionSource.id,
    sourceKey: source,
  });
  return {
    type: "estimate",
    decisionCounts,
    replayProgress,
    failureEvidenceCounts: { current, prospective },
  } as const;
});

process.stdout.write(
  `${JSON.stringify({ source, rule, currentVersion, proposedVersion, strategy: sharedTextRuleReplayStrategy(rule), ...result })}\n`,
);
process.exit(result.type === "estimate" ? 0 : 1);

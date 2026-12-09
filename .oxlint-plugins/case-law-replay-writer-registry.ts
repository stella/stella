/**
 * Unguarded replay writes, keyed by file and `owner`: the named functions
 * around them, outermost first (`enclosingScopePath`). `sites` counts the
 * writes the owner holds, stated only when there is more than one; the rule
 * reports any past that count. Entries are sorted by file, then owner.
 */
export type ReplayWriterOwner = {
  file: string;
  owner: string;
  sites?: number;
} & (
  | { kind: "pending" }
  | { kind: "transition"; invariant: { file: string; test: string } }
);

export const REPLAY_WRITER_REGISTRY = [
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "advancePreviewCursor",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "chooseSource",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "compact",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "completeBatch",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "pendingInTransaction",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "pickUpBatch",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "previewBatch",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "recordFailure",
    sites: 3,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "recordPreviewFailure",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "recordTick",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "recordVerifiedProgress",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "reserveBatch",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "resetDryRunCursor",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    owner: "saveGateState",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/citations.ts",
    owner: "settleRuleVerdicts",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/corpus-mirror.ts",
    owner: "settleCaseLawCorpusMirrorTx",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-identity.ts",
    owner: "findExistingDecisionTx",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-identity.ts",
    owner: "resolveDecisionIdentityTx",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row-update.ts",
    owner: "describeRowUpdateTx",
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row.ts",
    owner: "writeDecisionRow",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/source-observation.ts",
    owner: "allocateSourceObservationOrder",
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "source observation allocation always advances a stored counter",
    },
  },
  {
    file: "apps/api/src/handlers/case-law/polarity/rule-engine.ts",
    owner: "incrementMatchCount",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/billing/invoice-send-revocation.ts",
    owner: "revokeInvoiceSendSelection",
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/invoice-links/invoice-links.integration.test.ts",
      test: "a revoked link opens nothing, and revoking keeps the first revocation",
    },
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    owner: "readjudicateAmbiguousCitations",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    owner: "reopenCitations",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    owner: "reopenCitationsForDecisionKey",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    owner: "reopenCitationsForKeys",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    owner: "reopenCitationsFrom",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    owner: "writeCitationResolutionCursor",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/provision-state-backfill/backfill.ts",
    owner: "advanceCursor",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/corpus-ingestion-checkpoint.ts",
    owner: "advanceCorpusIngestionCheckpoint",
    sites: 3,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/partner-client-operator.ts",
    owner: "changePartnerOAuthClientInTransaction",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/service-client-operator.ts",
    owner: "changeServiceOAuthClientInTransaction",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "claimInvoiceExpenses",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "claimInvoiceTimeEntries",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "deriveCaseLawParsedInputStateBatch",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "executeScopedUpsertWrites",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "lifecycleUpdate",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "releaseInvoiceExpenses",
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/invoices/lines/lines.integration.test.ts",
      test: "releasing an invoice's expenses changes only the expenses still on it",
    },
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "releaseInvoiceTimeEntries",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "transitionScopedBatch",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "transitionScopedCount",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    owner: "transitionScopedSample",
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "a sampled scoped transition writes only rows that change state",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-search-index.ts",
    owner: "indexDecision.writeProjection",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-search-index.ts",
    owner: "recordSearchBackfillFailure",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-source-ingestion-lease.ts",
    owner: "acquireCaseLawSourceIngestionLease",
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "lease acquisition and release change selected ownership",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-source-ingestion-lease.ts",
    owner: "acquireCaseLawSourceIngestionLease.release",
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "lease acquisition and release change selected ownership",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-source-ingestion-lease.ts",
    owner: "writeCaseLawSourceLeaseRenewal",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    owner: "beginCorpusIndexGenerationRebuildTx",
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    owner: "markCorpusIndexGenerationRetiredTx",
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/legal-search/corpus-index-generation-retire.db.test.ts",
      test: "retire moves a building generation to retired with its receipt, and from that commit no writer projects it",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    owner: "setServingCorpusIndexGenerationTx",
    sites: 2,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/removal-reconciliation-store.ts",
    owner: "persistRemovalOutcomeTx",
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/case-law/ingestion/removal-retry-lane.postgres.test.ts",
      test: "bounded retries leave the remainder due for the next run",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/removal-reconciliation-store.ts",
    owner: "retainClaimedErasureTx",
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/case-law/ingestion/removal-retry-lane.postgres.test.ts",
      test: "a claimed retry classifies a restored decision without a publisher probe",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/withdrawal-hold-store.ts",
    owner: "deferWithdrawalHoldTx",
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/case-law/ingestion/supplement-ingestion.db.test.ts",
      test: "a pending absorption hold whose supplement is placed in no judgment waits for its next placement",
    },
  },
] as const satisfies readonly ReplayWriterOwner[];

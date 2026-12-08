export type ReplayWriterOwner = {
  file: string;
  line: number;
} & (
  | { kind: "pending" }
  | { kind: "transition"; invariant: { file: string; test: string } }
);

export const REPLAY_WRITER_REGISTRY = [
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 766,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 929,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1111,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1131,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1344,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1740,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1826,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1861,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 1927,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2039,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2187,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2208,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2240,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2486,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2513,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2552,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2616,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2637,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2746,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/background-replay-store.ts",
    line: 2866,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/citations.ts",
    line: 249,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/corpus-mirror.ts",
    line: 90,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-identity.ts",
    line: 762,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-identity.ts",
    line: 1059,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row-update.ts",
    line: 866,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row.ts",
    line: 488,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row.ts",
    line: 560,
    kind: "pending",
  },
  {
    file: "apps/api/src/handlers/case-law/ingestion/pipeline/source-observation.ts",
    line: 44,
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "source observation allocation always advances a stored counter",
    },
  },
  {
    file: "apps/api/src/handlers/case-law/polarity/rule-engine.ts",
    line: 422,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/billing/invoice-send-revocation.ts",
    line: 58,
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/invoice-links/invoice-links.integration.test.ts",
      test: "a revoked link opens nothing, and revoking keeps the first revocation",
    },
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    line: 1402,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    line: 1771,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    line: 2223,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    line: 2275,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    line: 2310,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/citation-resolution.ts",
    line: 2360,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/case-law/provision-state-backfill/backfill.ts",
    line: 152,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/corpus-ingestion-checkpoint.ts",
    line: 113,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/corpus-ingestion-checkpoint.ts",
    line: 158,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/corpus-ingestion-checkpoint.ts",
    line: 191,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/partner-client-operator.ts",
    line: 78,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/service-client-operator.ts",
    line: 137,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/service-client-operator.ts",
    line: 162,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 408,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 439,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 583,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 659,
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "a sampled scoped transition writes only rows that change state",
    },
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 765,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 1586,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 2169,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 2243,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 2309,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/db/transitions.ts",
    line: 2358,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-search-index.ts",
    line: 176,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-search-index.ts",
    line: 356,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-search-index.ts",
    line: 392,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-source-ingestion-lease.ts",
    line: 91,
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "lease acquisition and release change selected ownership",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-source-ingestion-lease.ts",
    line: 156,
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/case-law/replay-write-contracts.postgres.test.ts",
      test: "lease acquisition and release change selected ownership",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/case-law-source-ingestion-lease.ts",
    line: 221,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    line: 304,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    line: 313,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    line: 380,
    kind: "pending",
  },
  {
    file: "apps/api/src/lib/legal-search/corpus-index-generation-store.ts",
    line: 490,
    kind: "transition",
    invariant: {
      file: "apps/api/src/lib/legal-search/corpus-index-generation-retire.db.test.ts",
      test: "retire moves a building generation to retired with its receipt, and from that commit no writer projects it",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/removal-reconciliation-store.ts",
    line: 170,
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/case-law/ingestion/removal-retry-lane.postgres.test.ts",
      test: "a claimed retry classifies a restored decision without a publisher probe",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/removal-reconciliation-store.ts",
    line: 367,
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/case-law/ingestion/removal-retry-lane.postgres.test.ts",
      test: "bounded retries leave the remainder due for the next run",
    },
  },
  {
    file: "apps/api/src/lib/legal-search/withdrawal-hold-store.ts",
    line: 342,
    kind: "transition",
    invariant: {
      file: "apps/api/src/handlers/case-law/ingestion/supplement-ingestion.db.test.ts",
      test: "a pending absorption hold whose supplement is placed in no judgment waits for its next placement",
    },
  },
] as const satisfies readonly ReplayWriterOwner[];

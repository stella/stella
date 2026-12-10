import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-corpus-upload-intents",
  capability:
    "Reserving, releasing and cleaning the addresses a case-law corpus transfer writes",
  owner: ["apps/api/src/lib/legal-search/case-law-corpus-upload-intents.ts"],
  summary:
    "Every write to an upload reservation goes through its owner. A reservation is what makes bytes a transfer wrote findable, " +
    "so releasing one while its transfer can still land (before its lease ends) would leave those bytes with no owner; " +
    "the owner releases such reservations for cleanup at their lease's end and keeps them until then.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/db/schema", "@/api/db/schema/case-law"],
    names: ["caseLawCorpusUploadIntents"],
    allowed: [
      {
        path: "apps/api/src/db/entity-feature-gate-repair.ts",
        reason:
          "Full-schema policy introspection: renders the entity feature policies the online cutover installs; reads no rows.",
      },
      {
        path: "apps/api/src/lib/db/aggregate-lock.ts",
        reason:
          "Types the staged claim's row lock, which lives with every other lock owner; the reservations owner passes the table in.",
      },
      {
        path: "apps/api/src/handlers/case-law/publisher-removal.ts",
        reason:
          "Reads whether any reservation of a removed decision remains; writes none.",
      },
      {
        path: "apps/api/src/tests/query-perf/redaction-tombstone-seed.ts",
        reason: "Seeds and counts reservations for a query-plan fixture.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/pipeline-canonical.test.ts",
        reason: "Labels reservation writes in a recorded statement sequence.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/batch-concurrency.postgres.test.ts",
        reason:
          "Reads which reservations concurrent batches left, to prove none outlives its rows.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/corpus-stage-fences.postgres.test.ts",
        reason:
          "Seeds and reads staged reservations to race them against inserts, retries and cleanup, and ages their leases as the test's clock.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/insert-settled-budget.db.test.ts",
        reason:
          "Asserts no reservation outlives a settled insert, and lapses the stage's reservations as cleanup would.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/corpus-upload-owner.postgres.test.ts",
        reason:
          "Reads which packs reservations name, to prove every stored pack has an owner, and ages their leases as the test's clock.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/removal-reconciliation.postgres.test.ts",
        reason: "Seeds a reservation a publisher removal must erase.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/replay-apply.db.test.ts",
        reason: "Asserts a replay reserves nothing.",
      },
      {
        path: "apps/api/src/lib/legal-search/case-law-corpus-upload-intents.test.ts",
        reason: "Tests the owner.",
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/pipeline/settled-decision-writer.db.test.ts",
        reason:
          "Lapses a staged reservation as cleanup would, and reads what the writer left of each.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-pack-batch.db.test.ts",
        reason:
          "Seeds another writer's reservations and reads what the batch reserved.",
      },
    ],
  },
} as const satisfies OwnershipEntry;

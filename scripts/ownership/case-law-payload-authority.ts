import type { OwnershipEntry } from "../ownership-types.ts";

const id = "case-law-payload-authority";

const selectingPaths = [
  "apps/api/src/handlers/case-law/decision-body-restoration-read.ts",
  "apps/api/src/handlers/case-law/decisions/collection-body.ts",
  "apps/api/src/handlers/case-law/decisions/get.ts",
  "apps/api/src/handlers/case-law/ingestion/background-replay-runner.ts",
  "apps/api/src/handlers/case-law/ingestion/bulk-load/restore-chunk.ts",
  "apps/api/src/handlers/case-law/ingestion/bulk-load/stored-document.ts",
  "apps/api/src/handlers/case-law/ingestion/cz-isir-attachment-raw-scan.ts",
  "apps/api/src/handlers/case-law/ingestion/cz-regional-chain-backfill.ts",
  "apps/api/src/handlers/case-law/ingestion/cz-us-judges-backfill.ts",
  "apps/api/src/handlers/case-law/ingestion/eu-completion-runner.ts",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-existing.ts",
  "apps/api/src/handlers/case-law/ingestion/pipeline/decision-plan.ts",
  "apps/api/src/handlers/case-law/ingestion/pipeline/document-canary.ts",
  "apps/api/src/handlers/case-law/ingestion/pipeline/stored-judgment.ts",
  "apps/api/src/handlers/case-law/ingestion/reconciliation-engine.ts",
  "apps/api/src/handlers/case-law/ingestion/replay.ts",
  "apps/api/src/handlers/case-law/ingestion/reread-run.ts",
  "apps/api/src/handlers/case-law/ingestion/supplement-fold.ts",
  "apps/api/src/handlers/chat/chat-prompt.ts",
  "apps/api/src/handlers/legal-reader/annotations/document-blocks.ts",
  "apps/api/src/lib/case-law/corpus-ast-census.ts",
  "apps/api/src/lib/case-law/decision-analysis-ast.ts",
  "apps/api/src/lib/case-law/decision-ast-cache.ts",
  "apps/api/src/lib/case-law/payload-read-admission.test.ts",
  "apps/api/src/handlers/case-law/ingestion/portal-document-check.ts",
  "apps/api/src/lib/case-law/research-answer-runner.ts",
  "apps/api/src/lib/legal-search/case-law-raw-layout.ts",
  "apps/api/src/lib/legal-search/corpus-index-projection-materials.ts",
  "apps/api/src/lib/legal-search/corpus-passage-reader.test.ts",
  "apps/api/src/lib/legal-search/corpus-passage-reader.ts",
  "apps/api/src/lib/legal-search/expansion-vocabulary.ts",
  "apps/api/src/lib/legal-search/raw-source-storage.ts",
  "apps/api/src/lib/legal-search/sk-document-backfill.ts",
  "apps/api/src/lib/legal-search/sk-document-raw.test.ts",
  "apps/api/src/lib/legal-search/stored-ast-outcome.test.ts",
  "apps/api/src/lib/search/preview.ts",
  "apps/api/src/scripts/citation-probe-read.ts",
  "apps/api/src/scripts/complete-sk-us-raw.ts",
  "apps/api/src/scripts/corpus-column-trim.ts",
  "apps/api/src/scripts/eu-ecj-formex-refresh.ts",
  "apps/api/src/scripts/eu-ecj-maintenance/quarantine.ts",
  "apps/api/src/scripts/polarity-system-one-compare.ts",
];

export default {
  id,
  capability: "Issuing case-law payload read authority",
  owner: [
    "apps/api/src/lib/case-law/payload-read-authority.ts",
    "apps/api/src/lib/case-law/payload-read-admission.ts",
  ],
  summary:
    "Only the code that selects a row or verifies a source ownership fence can issue a branded payload owner. Downstream readers take the owner's selected generation.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@/api/lib/case-law/payload-read-authority",
      "@/api/lib/case-law/payload-read-admission",
    ],
    names: ["caseLawPayloadOwnerFromRow", "caseLawPayloadOwnerFromSelection"],
    within: ["apps/api/"],
    rollout: id,
    allowed: selectingPaths.map((path) => ({
      path,
      reason:
        "Selects or consumes the authoritative row or verified source ownership fence.",
    })),
  },
} as const satisfies OwnershipEntry;

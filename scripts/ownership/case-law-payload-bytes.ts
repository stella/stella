import type { OwnershipEntry } from "../ownership-types.ts";

const id = "case-law-payload-bytes";

const transportFixtures = [
  "apps/api/src/handlers/case-law/ingestion/pipeline-unread-items.db.test.ts",
  "apps/api/src/handlers/case-law/ingestion/replay-preview.db.test.ts",
  "apps/api/src/lib/legal-search/corpus-ast-recovery.test.ts",
  "apps/api/src/lib/legal-search/corpus-storage.test.ts",
  "apps/api/src/lib/legal-search/stored-ast-outcome.test.ts",
  "apps/api/src/scripts/complete-sk-us-raw-plan.test.ts",
  "apps/api/src/scripts/eu-ecj-maintenance/quarantine.db.test.ts",
];

export default {
  id,
  capability: "Reading stored case-law payload bytes",
  owner: ["apps/api/src/lib/case-law/payload-read-admission.ts"],
  summary:
    "Case-law readers carry the generation admitted by their existing row or source query. The byte transports stay behind the storage and admission owners, with verification and tombstone checks for packed ranges.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@/api/lib/case-law/payload-read-admission",
      "@/api/lib/legal-search/corpus-reads",
      "@/api/lib/legal-search/corpus-storage",
      "@/api/lib/legal-search/stored-raw",
      "@/api/lib/s3",
    ],
    names: [
      "readVerifiedCaseLawPayloadBytes",
      "readCorpusBytesAt",
      "readCorpusS3BytesBounded",
      "readCorpusS3Range",
      "readCorpusText",
      "readCorpusAst",
      "readCorpusSections",
      "readSizedCorpusAst",
      "readStoredRawFromS3",
      "readStoredRawBytes",
    ],
    within: ["apps/api/"],
    rollout: id,
    allowed: [
      ...transportFixtures.map((path) => ({
        path,
        reason:
          "Directly verifies the transport or inspects a synthetic stored object.",
      })),
      {
        path: "apps/api/src/lib/legal-search/corpus-storage.ts",
        reason: "Implements the shared corpus storage transport.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-reads.ts",
        reason:
          "Binds the shared transport to the deployment's packed tombstone reader.",
      },
      {
        path: "apps/api/src/lib/legal-search/legislation-version-blocks.ts",
        reason:
          "Reads legislation version payloads under their own version admission.",
      },
      {
        path: "apps/api/src/handlers/legislation/search-index.ts",
        reason:
          "Reads stored legislation text for its matching search index version.",
      },
      {
        path: "apps/api/src/lib/legal-search/expansion.ts",
        reason: "Reads the search dictionary manifest and dictionary objects.",
      },
      {
        path: "apps/api/src/lib/legal-search/stored-raw.ts",
        reason: "Transfers packed raw frames through the case-law transport.",
      },
      {
        path: "apps/api/src/lib/case-law/corpus-ast-census.ts",
        reason: "Examines verified bytes of ASTs the published row supplied.",
      },
    ],
  },
} as const satisfies OwnershipEntry;

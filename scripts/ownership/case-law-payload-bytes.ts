import type { OwnershipEntry } from "../ownership-types.ts";

const id = "case-law-payload-bytes";

const transportFixtures = [
  "apps/api/src/handlers/case-law/ingestion/pipeline-document-hold.db.test.ts",
  "apps/api/src/handlers/case-law/ingestion/pipeline-unread-items.db.test.ts",
  "apps/api/src/handlers/case-law/ingestion/replay-preview.db.test.ts",
  "apps/api/src/lib/legal-search/corpus-ast-recovery.test.ts",
  "apps/api/src/lib/legal-search/corpus-storage.test.ts",
  "apps/api/src/lib/legal-search/stored-ast-outcome.test.ts",
  "apps/api/src/lib/legal-search/stored-raw.postgres.test.ts",
  "apps/api/src/lib/s3.test.ts",
  "apps/api/src/scripts/complete-sk-us-raw-plan.test.ts",
  "apps/api/src/scripts/eu-ecj-maintenance/quarantine.db.test.ts",
  "apps/api/src/scripts/stored-raw-cli.test.ts",
];

export default {
  id,
  capability: "Reading stored case-law payload bytes",
  owner: [
    "apps/api/src/lib/case-law/payload-read-authority.ts",
    "apps/api/src/lib/case-law/payload-read-admission.ts",
  ],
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
      "readCorpusBytesAt",
      "readCorpusS3Bytes",
      "readCorpusS3BytesBounded",
      "readCorpusS3ObjectBounded",
      "readCorpusS3Range",
      "readCorpusText",
      "readCorpusAst",
      "readCorpusSections",
      "readSizedCorpusAst",
      "readStoredRawFromS3",
      "readStoredRawBytes",
      "createStoredRawS3Reader",
      "createStoredRawBytesReader",
      "withReadableCorpusMember",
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
        path: "apps/api/src/lib/legal-search/legislation-stored-original.ts",
        reason:
          "Reads a legislation source's own content-addressed original for ingestion.",
      },
      {
        path: "apps/api/src/lib/legal-search/raw-source-storage.ts",
        reason:
          "Verifies an existing standing legislation or soft-law object on conditional write.",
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
        path: "apps/api/src/lib/legal-search/corpus-address-holds.ts",
        reason:
          "Reads a pack's member kinds before the pack may be deleted; returns no payload.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-ast-cache.ts",
        reason: "Checks packed member denial before reusing a parsed AST.",
      },
      {
        path: "apps/api/src/handlers/case-law/judges/portrait.ts",
        reason:
          "Reads bounded judge portrait images after the portrait-specific row check.",
      },
      {
        path: "apps/api/src/scripts/stored-raw-cli.ts",
        reason:
          "Binds operator-specific storage options to a required case-law owner and gated runner.",
      },
    ],
  },
} as const satisfies OwnershipEntry;

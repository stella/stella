import type { OwnershipEntry } from "../ownership-types.ts";

const id = "case-law-payload-bytes";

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
      "@/api/lib/legal-search/corpus-storage",
      "@/api/lib/s3",
    ],
    names: [
      "readVerifiedCaseLawPayloadBytes",
      "readCorpusBytesAt",
      "readCorpusS3BytesBounded",
      "readCorpusS3Range",
    ],
    within: [
      "apps/api/src/handlers/case-law/",
      "apps/api/src/lib/case-law/",
      "apps/api/src/lib/legal-search/",
      "apps/api/src/scripts/",
      "apps/api/scripts/",
    ],
    rollout: id,
    allowed: [
      {
        path: "apps/api/src/lib/legal-search/corpus-storage.ts",
        reason: "Implements the shared corpus storage transport.",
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

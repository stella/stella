import type { OwnershipEntry } from "../ownership-types.ts";

const id = "case-law-raw-read";

export default {
  id,
  capability: "Reading stored case-law source payloads",
  owner: ["apps/api/src/lib/legal-search/stored-raw.ts"],
  summary:
    "The stored raw reader resolves object and pack addresses, applies byte limits, and checks pack tombstones. This row confines direct clients, streams, and document ranges for case law and API maintenance scripts. The stored-file-read owner confines the usual object readers.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/s3", "@aws-sdk/client-s3", "bun"],
    names: [
      "GetObjectCommand",
      "S3Client",
      "getFreshAbortableS3",
      "getS3",
      "hashS3ObjectSha256WithSignal",
      "openS3ObjectStream",
      "openS3ObjectStreamIfPresent",
      "openS3ObjectStreamWithSignal",
      "readDocumentS3Range",
      "readS3BytesBounded",
    ],
    within: [
      "apps/api/src/handlers/case-law/",
      "apps/api/src/lib/case-law/",
      "apps/api/src/lib/legal-search/",
      "apps/api/src/scripts/",
      "apps/api/scripts/",
    ],
    rollout: id,
    allowed: [],
  },
} as const satisfies OwnershipEntry;

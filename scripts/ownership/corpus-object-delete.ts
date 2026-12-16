import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-object-delete",
  capability: "Deleting an object from the corpus bucket",
  owner: ["apps/api/src/lib/legal-search/corpus-address-holds.ts"],
  summary:
    "A corpus object is deleted only while its address is held, so no writer relies on an object whose delete can still be " +
    "applied. The owner records the hold, sends the one request and ends the hold; packs with raw members stay.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/s3"],
    names: ["deleteCorpusS3ObjectOnce"],
    allowed: [
      {
        path: "apps/api/src/lib/legal-search/corpus-storage-cancellation.test.ts",
        reason:
          "Proves that cancelling a group of deletes reaches the requests in flight.",
      },
    ],
  },
} as const satisfies OwnershipEntry;

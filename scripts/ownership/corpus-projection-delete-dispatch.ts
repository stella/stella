import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-projection-delete-dispatch",
  capability: "Sending a corpus projection delete task to the engine",
  owner: [
    "apps/api/src/lib/legal-search/corpus-index-projection-delete-batch.ts",
    "apps/api/src/lib/legal-search/corpus-index-projection-cleanup-store.ts",
  ],
  summary:
    "The engine's delete planner runs a search per open delete task on every split the task may reach, each minute, so many small tasks cost it what a few large ones do not. An engine delete takes only a `CorpusProjectionDeleteRequest`, a coalesced batch or a prompt erasure, and only the coalesced cleanup claim (`claimCoalescedCorpusProjectionCleanupTx`) makes one, under its generation's window (`CORPUS_PROJECTION_DELETE_COALESCING`). The ungated claim it wraps stays inside the store.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@/api/lib/legal-search/corpus-index-projection-delete-batch",
      "@/api/lib/legal-search/corpus-index-projection-cleanup-store",
    ],
    names: [
      "coalescedCorpusProjectionDeleteBatch",
      "erasureCorpusProjectionDelete",
      "claimCorpusProjectionCleanupTx",
    ],
    allowed: [],
  },
} as const satisfies OwnershipEntry;

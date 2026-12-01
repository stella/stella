import {
  type CorpusProjectionAppendPacer,
  createCorpusProjectionAppendPacer,
} from "@/api/lib/legal-search/corpus-index-projection-append-pacer";

/**
 * A pacer whose budget no test request reaches and whose clock never moves,
 * for suites that are not about pacing: every request's turn is now.
 */
export const unpacedCorpusProjectionAppendPacer =
  (): CorpusProjectionAppendPacer =>
    createCorpusProjectionAppendPacer({
      budget: {
        indexBytesPerS: Number.MAX_SAFE_INTEGER,
        walBytes: Number.MAX_SAFE_INTEGER,
      },
      schedule: {
        nowMs: () => 0,
        sleep: async () => {
          await Promise.resolve();
        },
      },
    });

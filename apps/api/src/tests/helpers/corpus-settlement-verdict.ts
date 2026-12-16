import { panic } from "better-result";

import type { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import type {
  CorpusProjectionCleanupSettlementProof,
  CorpusProjectionCleanupSettlementResult,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";

type SettlementVerdict = Awaited<
  ReturnType<typeof CorpusProjectionCleanupSettlementProof.verifyAll>
>[number];

const isRetryableEngineRead = ({
  reach,
  rejection,
}: CorpusIndexError): boolean => {
  switch (reach) {
    case "listing_changed":
    case "unreachable":
      return true;
    case "answered":
      return rejection === "transient";
    case "budget_expired":
    case "caller_aborted":
    case "index_missing":
      return false;
    default:
      reach satisfies never;
      return panic("Unknown settlement read outcome");
  }
};

/**
 * A settlement verdict as one poll of a wait reads it: the result, or
 * undefined when the engine's read is worth asking again, so the wait goes
 * on. Any other engine error ends the wait at once, with that error as the
 * cause.
 */
export const polledSettlement = (
  verdict: SettlementVerdict | undefined,
): CorpusProjectionCleanupSettlementResult | undefined => {
  if (verdict === undefined) {
    return panic("Expected one settlement verdict");
  }
  const { result } = verdict;
  if (result.isOk()) {
    return result.value;
  }
  return isRetryableEngineRead(result.error)
    ? undefined
    : panic(`Settlement read failed: ${result.error.message}`, result.error);
};

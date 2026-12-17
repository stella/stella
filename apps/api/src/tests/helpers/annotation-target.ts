import type { ReaderDocumentTargetType } from "@stll/api-contract/legal-reader-annotations";

import { resolvedDecisionIdForTesting } from "@/api/lib/case-law/public-subject";
import type { SavedDecisionAddresses } from "@/api/lib/case-law/saved-decision-addresses";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/**
 * The identity a stubbed annotation gate answers with for a document opened
 * at its own id, nothing absorbed into it: what `resolveAnnotationTarget`
 * reads for such a document.
 */
export const directAnnotationTarget = ({
  targetId,
  targetType,
}: {
  targetId: string;
  targetType: ReaderDocumentTargetType;
}): {
  targetId: string;
  openedThrough: null;
  savedAddresses: SavedDecisionAddresses | null;
} => {
  if (targetType !== "decision") {
    return { targetId, openedThrough: null, savedAddresses: null };
  }
  const decisionId = brandPersistedCaseLawDecisionId(targetId);
  return {
    targetId,
    openedThrough: null,
    savedAddresses: {
      decisionId: resolvedDecisionIdForTesting(decisionId),
      addresses: [{ id: decisionId, anchorPrefix: "" }],
    },
  };
};
